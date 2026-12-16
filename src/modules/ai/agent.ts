import Anthropic from '@anthropic-ai/sdk';
import type { AuthContext } from '../../core/auth';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { runTool, toolsFor } from './tools';
import { inApp } from '../notifications/store';
import { assertWithinBudget, costOf, recordUsage, WARN_AT, warnNearBudget } from './usage';

/** The key lives only in the server environment; it is never stored, logged or sent to the browser. */
export const aiConfigured = () => !!process.env.ANTHROPIC_API_KEY;

let shared: Anthropic | null = null;
const client = () => {
  if (!aiConfigured()) throw new AppError('UNAVAILABLE', 'The AI assistant is not set up on this server yet.');
  return (shared ??= new Anthropic({ maxRetries: 2 }));
};

type Run = {
  auth: AuthContext;
  kind: 'chat' | 'report';
  model: string;
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  effort: 'low' | 'medium' | 'high';
  maxTokens: number;
  /** Server-side fallback when the model declines; Sonnet supports it, Haiku does not */
  fallback?: boolean;
};

const MAX_TURNS = 8;

/*
 * One chat and one report per person at a time, so parallel requests cannot all pass the same
 * budget check. In memory because the API runs as a single process (PM2 fork mode).
 */
const running = new Set<string>();

/**
 * The tool loop: Claude asks for lookups, we run them with the user's own access and hand back
 * the results, until it answers. Every call is metered against the monthly budgets.
 */
export const runAgent = async (run: Run) => {
  const anthropic = client();
  const key = `${run.auth.userId}:${run.kind}`;
  if (running.has(key)) throw new AppError('LIMIT_REACHED', 'The assistant is still working on your last request. Wait for it to finish.');
  running.add(key);
  try {
    return await loop(anthropic, run);
  } finally {
    running.delete(key);
  }
};

const loop = async (anthropic: Anthropic, run: Run) => {
  // Spend is read once, then tracked here call by call
  const [budget, tools] = await Promise.all([assertWithinBudget(run.auth.userId), toolsFor(run.auth)]);
  let { spentUsd, siteSpentUsd } = budget;
  const definitions = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const messages = [...run.messages];
  const steps: string[] = [];
  const end = (text: string, complete: boolean) => ({ text, steps: [...new Set(steps)], complete });

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (spentUsd >= budget.budgetUsd || siteSpentUsd >= budget.siteBudgetUsd) {
      return end('This month’s AI budget ran out partway through. An admin can raise it, or it resets on the 1st.', false);
    }
    let response: Anthropic.Beta.BetaMessage;
    try {
      // Streamed so long reports are not cut off by the SDK's request timeout
      response = await anthropic.beta.messages
        .stream({
          model: run.model,
          max_tokens: run.maxTokens,
          system: run.system,
          tools: definitions,
          messages,
          output_config: { effort: run.effort },
          // Caches the system prompt and tool list, which stay the same from call to call
          cache_control: { type: 'ephemeral' },
          ...(run.fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        })
        .finalMessage();
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) throw new AppError('LIMIT_REACHED', 'The AI service is busy. Try again in a minute.');
      if (err instanceof Anthropic.APIError) {
        logger.error({ status: err.status, type: err.name }, 'AI request failed');
        throw new AppError('UNAVAILABLE', 'The AI service could not answer just now. Try again shortly.');
      }
      throw err;
    }
    const model = response.model ?? run.model;
    await recordUsage(run.auth.userId, run.kind, model, response.usage);
    const cost = costOf(model, response.usage);
    const crossing = spentUsd < WARN_AT * budget.budgetUsd && spentUsd + cost >= WARN_AT * budget.budgetUsd;
    spentUsd += cost;
    if (crossing) inApp(() => warnNearBudget(run.auth.userId, spentUsd, budget.budgetUsd));
    siteSpentUsd += cost;

    if (response.stop_reason === 'refusal') return end('I can’t help with that request.', false);
    const uses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (response.stop_reason === 'max_tokens') {
      return end(`${text}\n\n(The answer was cut short. Ask a narrower question for the rest.)`.trim(), false);
    }
    if (response.stop_reason !== 'tool_use' || uses.length === 0) return end(text || 'I could not find an answer to that.', !!text);

    messages.push({ role: 'assistant', content: response.content as Anthropic.Beta.BetaContentBlockParam[] });
    const results = await Promise.all(uses.map((use) => runTool(tools, run.auth, use.name, use.input)));
    uses.forEach((use) => steps.push(tools.find((t) => t.name === use.name)?.label ?? use.name));
    messages.push({
      role: 'user',
      content: results.map((r, i) => ({ type: 'tool_result' as const, tool_use_id: uses[i]!.id, content: r.content, is_error: r.error || undefined })),
    });
  }
  return end('That needed more lookups than I am allowed for one question. Try narrowing it down.', false);
};
