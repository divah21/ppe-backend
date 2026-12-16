import { QueryTypes } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { sequelize } from '../../core/db';
import { AppError, notFound } from '../../core/errors';
import { logger } from '../../core/logger';
import { notify } from '../notifications/store';
import { localDay } from '../../core/dates';
import { runAgent } from './agent';
import type { ChatInput, ReportInput } from './schemas';
import { assertWithinBudget, CHAT_MODEL, REPORT_MODEL } from './usage';

// Kept free of dates and names so it is the same on every call and stays cached
const CHAT_SYSTEM = `You are the assistant inside a mine's PPE (personal protective equipment) management system.
You help Admin, Stores and SHEQ staff understand stock, issues, renewals, compliance, failures, visitor PPE, spend and anomaly flags.

Answer only from what the tools return. If the tools do not cover something, say so plainly rather than guessing.
You can only read data; you cannot change anything. If asked to make a change, say which screen in the system does it.
Keep answers short and concrete: lead with the answer, then the key figures. Use a small table when comparing several things.
Refer to people by name and works number, and to items by name. Money is in the site's currency as the tools give it.`;

const REPORT_SYSTEM = `You write management reports for a mine's PPE (personal protective equipment) management system.
Use the tools to gather the figures, then write the report in Markdown: a one-paragraph summary, then sections with headings,
short paragraphs, bullet points and tables where they help. Every figure must come from a tool result; never invent one.
Where data is missing or thin, say so. End with a short "Recommended actions" section. Write for managers: plain, direct, no filler.`;

const TEMPLATES: Record<ReportInput['template'], { title: string; brief: string }> = {
  compliance: {
    title: 'PPE compliance report',
    brief: 'Compliance across the site: who holds what their job title requires, who is missing or expired items, renewals due and overdue, and the departments most behind.',
  },
  spend: {
    title: 'PPE spend report',
    brief: 'Spend for the period by department, section and item, the biggest cost drivers, and the coming renewal demand against stock with its cost.',
  },
  failures: {
    title: 'Failure investigation report',
    brief:
      'Failures and early failures: which items, batches, sections, job titles and people fail before their expected life. For each pattern, weigh the evidence for a batch or quality problem, care and handling, or workload and conditions, give a confidence, and recommend a decision (quarantine batch, supplier claim, retrain, change frequency, change product). Suitable for a supplier claim where the evidence supports one.',
  },
  anomalies: {
    title: 'Anomaly review',
    brief: 'The open anomaly flags: what each shows, how serious it is, which look like genuine problems and which are likely noise, in priority order with a recommended decision for each.',
  },
  custom: { title: 'PPE report', brief: '' },
};

export const chat = async (auth: AuthContext, input: ChatInput) => {
  const messages = input.messages.map((m, i) => ({
    role: m.role,
    // Today's date rides on the newest question so the cached prefix stays the same
    content: i === input.messages.length - 1 ? `(Today is ${localDay(new Date())}.)\n${m.content}` : m.content,
  }));
  return runAgent({ auth, kind: 'chat', model: CHAT_MODEL, system: CHAT_SYSTEM, messages, effort: 'low', maxTokens: 4000 });
};

const generate = async (auth: AuthContext, input: ReportInput, id: string) => {
  const template = TEMPLATES[input.template];
  const title = template.title;
  const brief = input.template === 'custom' ? input.brief! : `${template.brief}${input.brief ? `\nAlso: ${input.brief}` : ''}`;
  const set = (fields: string, replacements: Record<string, unknown>) =>
    sequelize.query(`UPDATE ai_reports SET ${fields} WHERE id = :id`, { replacements: { id, ...replacements } });
  try {
    const result = await runAgent({
      auth,
      kind: 'report',
      model: REPORT_MODEL,
      system: REPORT_SYSTEM,
      messages: [{ role: 'user', content: `Write a report for ${input.from} to ${input.to} (today is ${localDay(new Date())}).\n\n${brief}` }],
      effort: 'medium',
      maxTokens: 32000,
      fallback: true,
    });
    if (!result.complete) {
      await set(`status = 'failed', error = :error`, { error: 'The report could not be finished. Try a shorter period or a narrower brief.' });
      return;
    }
    const heading = input.template === 'custom' ? /^#\s+(.+)$/m.exec(result.text)?.[1]?.slice(0, 200) : undefined;
    await set(`status = 'ready', markdown = :md, title = :title`, { md: result.text, title: heading ?? title });
    await notify([auth.userId], { type: 'ai.report', title: `${heading ?? title} is ready`, link: '/v2/assistant/reports' });
  } catch (err) {
    const message = err instanceof AppError ? err.message : 'The report could not be written. Try again later.';
    if (!(err instanceof AppError)) logger.error({ err: (err as Error).message }, 'AI report failed');
    await set(`status = 'failed', error = :error`, { error: message });
  }
};

/** Starts a report in the background; the page polls until it is ready or failed. */
export const startReport = async (auth: AuthContext, input: ReportInput) => {
  const [busy] = await sequelize.query<{ id: string }>(`SELECT id FROM ai_reports WHERE user_id = :userId AND status = 'writing' LIMIT 1`, {
    replacements: { userId: auth.userId },
    type: QueryTypes.SELECT,
  });
  if (busy) throw new AppError('LIMIT_REACHED', 'Your last report is still being written. Wait for it to finish.');
  await assertWithinBudget(auth.userId);
  const title = TEMPLATES[input.template].title;
  const [row] = await sequelize.query<{ id: string }>(
    `INSERT INTO ai_reports (user_id, template, title, period_from, period_to) VALUES (:userId, :template, :title, :from, :to) RETURNING id`,
    { replacements: { userId: auth.userId, template: input.template, title, from: input.from, to: input.to }, type: QueryTypes.SELECT },
  );
  const id = row!.id;
  void generate(auth, input, id);
  return { id, title, status: 'writing' as const };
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
  created_at: Date;
};
// The list leaves out the report text, which can be long
const LIST_COLUMNS = 'id, template, title, status, error, period_from, period_to, created_at';
const toReport = (r: Omit<ReportRow, 'markdown'>) => ({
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
  return { ...toReport(row), markdown: row.markdown };
};

/** A restart mid-report would otherwise leave it writing forever */
export const failInterruptedReports = () =>
  sequelize.query(`UPDATE ai_reports SET status = 'failed', error = 'The server restarted while this report was being written.' WHERE status = 'writing'`);
