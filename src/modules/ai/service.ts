import { QueryTypes } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { models, sequelize } from '../../core/db';
import { scopeOf } from '../../core/scope';
import { roleLabel } from '../roles/service';
import { AppError, forbidden, notFound } from '../../core/errors';
import { logger } from '../../core/logger';
import { notify } from '../notifications/store';
import { localDay } from '../../core/dates';
import { Cancelled, runAgent, type Hooks, type Run } from './agent';
import { type ReportDoc, longDate, markdownSections, prepare, toMarkdown } from '../../core/report';
import { capitalise } from '../../core/report/theme';
import { settingValue } from '../settings/service';
import { BRIEFINGS, briefingFor } from './briefings';
import { compose, outline, parseNarrative } from './briefings/narrative';
import { assemble, promptFor, type Prompt, type PromptKey } from './prompts';
import type { Briefing, Narrative } from './briefings/types';
import type { Tier } from './providers';
import type { ChatInput, ReportInput } from './schemas';
import { searchKnowledge } from './knowledge';
import { canUse } from './tools';
import { assertCanAnswer } from './usage';

const personName = (auth: AuthContext) => {
  const employee = auth.user.employee;
  return employee ? `${employee.firstName} ${employee.lastName}` : String(auth.user.username ?? 'a user');
};

/** What the person's account can see, e.g. "the Processing department" */
const areaOf = async (auth: AuthContext) => {
  const scope = scopeOf(auth);
  // The scope is the account's, which is usually but not always the person's own section
  const area =
    scope.kind === 'mine'
      ? null
      : scope.kind === 'section'
        ? await models.Section.findByPk(scope.id, { attributes: ['name'], include: [{ model: models.Department, as: 'department', attributes: ['name'] }] })
        : await models.Department.findByPk(scope.id, { attributes: ['name'] });
  return !area
    ? scope.kind === 'mine' ? 'the whole site' : 'no area yet'
    : scope.kind === 'section'
      ? `the ${area.name} section${area.department ? ` in ${area.department.name}` : ''}`
      : `the ${area.name} department`;
};

/** Who is asking, so Abi can frame answers by their scope; rides on the newest question to keep the cached prefix stable */
const whoIsAsking = async (auth: AuthContext, page?: string, area?: string) => {
  const name = personName(auth);
  const where = area ?? (await areaOf(auth));
  const role = roleLabel(auth.role, auth.user.role?.description);
  const on = page ? ` They asked from the app page ${page}.` : '';
  return `(Today is ${localDay(new Date())}. You are talking to ${name} (role: ${role}), who can see ${where}.${on})`;
};

// Questions that need reasoning across figures go to the large models; quick lookups stay small and fast
const ANALYSIS = /\b(why|analy[sz]\w*|compar\w*|trends?|patterns?|recommend\w*|should we|caus\w*|forecast\w*|predict\w*|summar\w*|investigat\w*|break ?down|worst|versus|vs)\b/i;
export const tierFor = (question: string): Tier => (question.length > 300 || ANALYSIS.test(question) ? 'large' : 'small');

// How-to questions get the guide's best matches up front, which saves the model a help call
const HOW_TO = /\b(how (do|can|to|does)|who (can|approves|sees)|what (does|is|happens)|why can'?t|can i|where do)\b/i;
const helpNotes = (question: string) => {
  const notes = HOW_TO.test(question) ? searchKnowledge(question, 2) : [];
  return notes.length ? `\n\nHelp notes:\n${notes.map((n) => `## ${n.title}\n${n.text}`).join('\n')}` : '';
};

type Live = { page?: string; hooks?: Hooks; signal?: AbortSignal; /** A draft being tried out instead of the prompt in use */ prompt?: Prompt };

const versionsOf = (...prompts: Prompt[]) => Object.fromEntries(prompts.map((p) => [p.key, p.version]));

/** Answers the last question of a conversation; the page the person asked from, if given, frames it. */
export const answer = async (auth: AuthContext, history: ChatInput['messages'], live: Live = {}) => {
  const [context, prompt] = await Promise.all([whoIsAsking(auth, live.page), live.prompt ?? promptFor('chat.system')]);
  const last = history.length - 1;
  const question = history[last]!.content;
  const messages = history.map((m, i) =>
    m.role === 'user'
      ? { role: 'user' as const, content: i === last ? `${context}\n${m.content}${helpNotes(question)}` : m.content }
      : { role: 'assistant' as const, text: m.content, calls: [] }
  );
  const tier = tierFor(question);
  const result = await runAgent({
    auth,
    kind: 'chat',
    tier,
    system: prompt.text,
    messages,
    effort: tier === 'small' ? 'low' : 'medium',
    maxTokens: 4000,
    hooks: live.hooks,
    signal: live.signal,
  });
  return { ...result, prompts: versionsOf(prompt) };
};

export const chat = async (auth: AuthContext, input: ChatInput) => {
  const { prompts: _versions, ...result } = await answer(auth, input.messages);
  return result;
};

// Older providers wrap JSON in prose or fences; one firm reminder usually fixes it
const JSON_ONLY = 'Reply with the JSON object only: no prose before or after it, no code fence.';
const DRAFTED = 'Figures are computed by the PPE System from its records. The commentary was drafted with AI from those figures; check it before sharing.';
const UNWRITTEN = 'Figures are computed by the PPE System from its records. The commentary could not be written this time; generate the report again for it.';
const AGENT_WRITTEN = "Drafted with AI from the PPE System's records; check figures before sharing.";

type Asker = { who: string; area: string };

/**
 * Abi's commentary on figures the system already computed. Null when no usable reply came back,
 * including when the model is busy or over its limit, so the figures still go out on their own.
 */
const writeNarrative = async (auth: AuthContext, input: ReportInput, title: string, prompts: { system: Prompt; brief: Prompt }, briefing: Briefing, asker: Asker, signal?: AbortSignal) => {
  const prompt = [
    asker.who,
    `REPORT: ${title}, ${input.from} to ${input.to}.`,
    prompts.brief.text,
    input.brief ? `The reader also asked: ${input.brief}` : '',
    `SECTIONS:\n${outline(briefing.sections).join('\n')}`,
    `FACTS:\n${JSON.stringify(briefing.facts)}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const messages: Run['messages'] = [{ role: 'user', content: prompt }];
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runAgent({ auth, kind: 'report', tier: 'large', system: prompts.system.text, messages, effort: 'medium', maxTokens: 10000, tools: false, signal });
      const narrative = result.complete ? parseNarrative(result.text) : null;
      // A reply cut short or empty will not improve by asking again for the same thing
      if (narrative || !result.complete || !result.text.trim()) return narrative;
      messages.push({ role: 'assistant', text: result.text, calls: [] }, { role: 'user', content: JSON_ONLY });
    }
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    logger.warn({ err: (err as Error).message }, 'AI report commentary failed; sending the figures alone');
  }
  return null;
};

/** The report, built from system figures where a template has them and written by the agent otherwise */
type Built = { doc: ReportDoc | null; prompts: Record<string, number>; narrative?: Narrative | null };

const buildReport = async (auth: AuthContext, input: ReportInput, currency: string, asker: Asker, test?: { prompt: Prompt; signal?: AbortSignal }): Promise<Built> => {
  const use = (key: PromptKey) => (test?.prompt.key === key ? test.prompt : promptFor(key));
  const briefed = briefingFor(input.template);
  if (briefed) {
    const [briefing, system, brief] = await Promise.all([briefed.build(auth, { from: input.from, to: input.to }, currency), use('report.narrative'), use(briefed.prompt)]);
    const narrative = await writeNarrative(auth, input, briefed.title, { system, brief }, briefing, asker, test?.signal);
    return {
      doc: { title: briefed.title, subtitle: briefing.subtitle, sections: compose(briefing, narrative), notice: narrative ? DRAFTED : UNWRITTEN },
      prompts: versionsOf(system, brief),
      narrative,
    };
  }
  const prompt = await use('report.custom');
  const result = await runAgent({
    auth,
    kind: 'report',
    tier: 'large',
    system: prompt.text,
    messages: [{ role: 'user', content: `${asker.who}\nWrite a report for ${input.from} to ${input.to}.\n\n${input.brief}` }],
    effort: 'medium',
    maxTokens: 16000,
    signal: test?.signal,
  });
  const prompts = versionsOf(prompt);
  if (!result.complete) return { doc: null, prompts };
  return {
    doc: {
      title: /^#\s+(.+)$/m.exec(result.text)?.[1]?.replace(/\*\*/g, '').slice(0, 200) ?? CUSTOM_TITLE,
      sections: markdownSections(result.text),
      notice: AGENT_WRITTEN,
    },
    prompts,
  };
};

const periodLine = (from: string, to: string) => `${longDate(from)} to ${longDate(to)}`;

/** The currency and who is asking, which every report starts from */
const reportContext = async (auth: AuthContext) => {
  const [currency, area] = await Promise.all([settingValue('general', 'currency').then(String), areaOf(auth)]);
  return { currency, asker: { who: await whoIsAsking(auth, undefined, area), area } };
};

const generate = async (auth: AuthContext, input: ReportInput, id: string) => {
  const set = (fields: string, replacements: Record<string, unknown>) =>
    sequelize.query(`UPDATE ai_reports SET ${fields} WHERE id = :id`, { replacements: { id, ...replacements } });
  try {
    const { currency, asker } = await reportContext(auth);
    const { doc: built, prompts } = await buildReport(auth, input, currency, asker);
    if (!built) {
      await set(`status = 'failed', error = :error`, { error: 'The report could not be finished. Try a shorter period or a narrower brief.' });
      return;
    }
    const doc = prepare({
      ...built,
      subtitle: built.subtitle ?? periodLine(input.from, input.to),
      meta: [
        { label: 'Prepared for', value: `${personName(auth)} (${roleLabel(auth.role, auth.user.role?.description)})` },
        { label: 'Generated', value: localDay(new Date()) },
        { label: 'Covers', value: capitalise(asker.area) },
        { label: 'Currency', value: currency },
      ],
    });
    await set(`status = 'ready', doc = :doc, markdown = :md, title = :title, prompt_versions = :prompts`, {
      doc: JSON.stringify(doc),
      md: toMarkdown(doc),
      title: doc.title,
      prompts: JSON.stringify(prompts),
    });
    await notify([auth.userId], { type: 'ai.report', title: `${doc.title} is ready`, link: '/v2/assistant/reports' });
  } catch (err) {
    const message = err instanceof AppError ? err.message : 'The report could not be written. Try again later.';
    if (!(err instanceof AppError)) logger.error({ err: (err as Error).message }, 'AI report failed');
    await set(`status = 'failed', error = :error`, { error: message });
  }
};

const CUSTOM_TITLE = 'PPE report';

/** Starts a report in the background; the page polls until it is ready or failed. */
export const startReport = async (auth: AuthContext, input: ReportInput) => {
  const [busy] = await sequelize.query<{ id: string }>(`SELECT id FROM ai_reports WHERE user_id = :userId AND status = 'writing' LIMIT 1`, {
    replacements: { userId: auth.userId },
    type: QueryTypes.SELECT,
  });
  if (busy) throw new AppError('LIMIT_REACHED', 'Your last report is still being written. Wait for it to finish.');
  const briefed = briefingFor(input.template);
  if (briefed && !(await canUse(auth, briefed.tool))) throw forbidden('Your role cannot see the records this report needs.');
  await assertCanAnswer(auth.userId);
  const title = briefed?.title ?? CUSTOM_TITLE;
  const [row] = await sequelize.query<{ id: string }>(
    `INSERT INTO ai_reports (user_id, template, title, period_from, period_to) VALUES (:userId, :template, :title, :from, :to) RETURNING id`,
    { replacements: { userId: auth.userId, template: input.template, title, from: input.from, to: input.to }, type: QueryTypes.SELECT },
  );
  const id = row!.id;
  void generate(auth, input, id);
  return { id, title, status: 'writing' as const };
};

const TEST_QUESTION = 'Give me a short overview of PPE in my area this month.';
const TEST_BRIEF = 'A short overview of PPE in my area last month: stock, requests, compliance and failures.';

/** Which report a report prompt is tried on: its own template, or Spend for the shared commentary prompt */
const templateFor = (key: PromptKey): ReportInput['template'] =>
  key === 'report.custom' ? 'custom' : ((Object.entries(BRIEFINGS).find(([, b]) => b.prompt === key)?.[0] as ReportInput['template'] | undefined) ?? 'spend');

/**
 * Runs a prompt draft for the admin trying it, without saving anything: a chat prompt answers a
 * question, a report prompt writes the commentary for last month's figures, a custom report a brief.
 * It stops when the admin's browser gives up waiting.
 */
export const testPrompt = async (auth: AuthContext, key: PromptKey, content: string, sample: string | undefined, signal?: AbortSignal) => {
  const prompt = { key, version: -1, text: assemble(key, content) };
  const started = Date.now();
  if (key === 'chat.system') {
    const result = await answer(auth, [{ role: 'user', content: sample || TEST_QUESTION }], { prompt, signal });
    return { kind: 'answer' as const, text: result.text, model: result.model, complete: result.complete, ms: Date.now() - started };
  }
  const template = templateFor(key);
  const briefed = briefingFor(template);
  if (briefed && !(await canUse(auth, briefed.tool))) throw forbidden('Your role cannot see the records this report needs.');
  // Fails before the figures are gathered when the budget is already spent
  await assertCanAnswer(auth.userId);
  const today = localDay(new Date());
  const lastMonth = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, 0)).toISOString().slice(0, 10);
  const input: ReportInput = { template, from: `${lastMonth.slice(0, 7)}-01`, to: lastMonth, brief: template === 'custom' ? sample || TEST_BRIEF : sample };
  const { currency, asker } = await reportContext(auth);
  const built = await buildReport(auth, input, currency, asker, { prompt, signal });
  const text = built.doc ? toMarkdown(prepare(built.doc)) : '';
  return { kind: 'report' as const, text, wroteCommentary: template === 'custom' ? !!built.doc : !!built.narrative, ms: Date.now() - started };
};

type ReportRow = {
  id: string;
  template: string;
  title: string;
  status: 'writing' | 'ready' | 'failed';
  error: string | null;
  period_from: string;
  period_to: string;
  markdown: string;
  doc: ReportDoc | null;
  created_at: Date;
};
// The list leaves out the report text, which can be long
const LIST_COLUMNS = 'id, template, title, status, error, period_from, period_to, created_at';
const toReport = (r: Omit<ReportRow, 'markdown' | 'doc'>) => ({
  id: r.id,
  template: r.template,
  title: r.title,
  status: r.status,
  error: r.error,
  from: r.period_from,
  to: r.period_to,
  createdAt: r.created_at,
});

export const listReports = async (auth: AuthContext) =>
  (
    await sequelize.query<ReportRow>(`SELECT ${LIST_COLUMNS} FROM ai_reports WHERE user_id = :userId ORDER BY created_at DESC LIMIT 50`, {
      replacements: { userId: auth.userId },
      type: QueryTypes.SELECT,
    })
  ).map(toReport);

export const getReport = async (auth: AuthContext, id: string) => {
  const [row] = await sequelize.query<ReportRow>(`SELECT * FROM ai_reports WHERE id = :id AND user_id = :userId`, {
    replacements: { id, userId: auth.userId },
    type: QueryTypes.SELECT,
  });
  if (!row) throw notFound('Report');
  // Reports from before the report engine only have their markdown
  const doc =
    row.doc ??
    (row.markdown ? prepare({ title: row.title, subtitle: periodLine(row.period_from, row.period_to), sections: markdownSections(row.markdown), notice: AGENT_WRITTEN }) : null);
  return { ...toReport(row), markdown: row.markdown, doc };
};

/** A restart mid-report would otherwise leave it writing forever */
export const failInterruptedReports = () =>
  sequelize.query(`UPDATE ai_reports SET status = 'failed', error = 'The server restarted while this report was being written.' WHERE status = 'writing'`);
