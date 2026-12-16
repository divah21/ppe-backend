import type { AuthContext } from '../../core/auth';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { inApp } from '../notifications/store';
import { ProviderBusy, providersFor, type Msg, type Tier, type Turn } from './providers';
import { runTool, toolsFor } from './tools';
import { assertCanAnswer, paidAllowed, recordUsage, WARN_AT, warnNearBudget } from './usage';

export { aiConfigured } from './providers';

type Run = {
  auth: AuthContext;
  kind: 'chat' | 'report';
  tier: Tier;
  system: string;
  messages: Msg[];
  effort: 'low' | 'medium' | 'high';
  maxTokens: number;
};

const MAX_TURNS = 8;

/*
 * One chat and one report per person at a time, so parallel requests cannot all pass the same
 * budget check. In memory because the API runs as a single process (PM2 fork mode).
 */
const running = new Set<string>();

/**
 * The tool loop: the model asks for lookups, we run them with the user's own access and hand back
 * the results, until it answers. Each turn goes to the first model in the chain that is free to
 * answer; once one answers, the rest of the conversation stays with it.
 */
export const runAgent = async (run: Run) => {
  const key = `${run.auth.userId}:${run.kind}`;
  if (running.has(key)) throw new AppError('LIMIT_REACHED', 'Abi is still working on your last request. Wait for it to finish.');
  running.add(key);
  try {
    return await loop(run);
  } finally {
    running.delete(key);
  }
};

const BUSY = 'Abi is busy or has reached today’s free limit. Try again in a few minutes.';

const loop = async (run: Run) => {
  // Paid spend is read once, then tracked here call by call
  const [budget, tools] = await Promise.all([assertCanAnswer(run.auth.userId), toolsFor(run.auth)]);
  let { spentUsd, siteSpentUsd } = budget;
  const chain = providersFor(run.tier);
  if (!chain.length) throw new AppError('UNAVAILABLE', 'Abi is not set up on this server yet.');
  const definitions = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const messages = [...run.messages];
  const steps: string[] = [];
  const end = (text: string, complete: boolean) => ({ text, steps: [...new Set(steps)], complete });
  let at = 0;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    let reply: Turn | null = null;
    while (!reply && at < chain.length) {
      const provider = chain[at]!;
      if (provider.paid && !paidAllowed({ ...budget, spentUsd, siteSpentUsd })) {
        at++;
        continue;
      }
      try {
        reply = await provider.complete({ system: run.system, messages, tools: definitions, maxTokens: run.maxTokens, effort: run.effort });
      } catch (err) {
        if (!(err instanceof ProviderBusy)) throw err;
        logger.info({ provider: provider.name, tier: run.tier, reason: err.message }, 'AI model busy, trying the next one');
        at++;
      }
    }
    if (!reply) {
      if (turn === 0) throw new AppError('LIMIT_REACHED', BUSY);
      return end(BUSY, false);
    }

    const recorded = recordUsage(run.auth.userId, run.kind, reply);
    const cost = reply.costUsd;
    const crossing = cost > 0 && spentUsd < WARN_AT * budget.budgetUsd && spentUsd + cost >= WARN_AT * budget.budgetUsd;
    spentUsd += cost;
    siteSpentUsd += cost;
    if (crossing) inApp(() => warnNearBudget(run.auth.userId, spentUsd, budget.budgetUsd));

    if (reply.stop !== 'tool') {
      await recorded;
      if (reply.stop === 'refusal') return end('I can’t help with that request.', false);
      if (reply.stop === 'length') return end(`${reply.text}\n\n(The answer was cut short. Ask a narrower question for the rest.)`.trim(), false);
      return end(reply.text || 'I could not find an answer to that.', !!reply.text);
    }

    const calls = reply.calls;
    messages.push({ role: 'assistant', text: reply.text, calls, raw: reply.raw });
    const [results] = await Promise.all([
      Promise.all(
        calls.map((call) =>
          call.bad ? { error: true, content: `${call.bad}. Call ${call.name} again with valid arguments.` } : runTool(tools, run.auth, call.name, call.input),
        ),
      ),
      recorded,
    ]);
    calls.forEach((call) => steps.push(tools.find((t) => t.name === call.name)?.label ?? call.name));
    messages.push({ role: 'tool', results: results.map((r, i) => ({ id: calls[i]!.id, content: r.content, error: r.error })) });
  }
  return end('That needed more lookups than I am allowed for one question. Try narrowing it down.', false);
};
