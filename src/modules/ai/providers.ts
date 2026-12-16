import Anthropic from '@anthropic-ai/sdk';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';

/*
 * Abi talks to two kinds of model through one shape:
 * - OpenRouter free models (no cost, rate-limited), tried first;
 * - Claude, only while a paid budget is set and left.
 * Each provider has a small and a large tier, so simple lookups never use the big models.
 */

export type Tier = 'small' | 'large';
type ProviderName = 'openrouter' | 'anthropic';
export type ToolDef = { name: string; description: string; input_schema: Record<string, unknown> };
/** `bad` is set when the model sent arguments that were not valid JSON */
export type Call = { id: string; name: string; input: Record<string, unknown>; bad?: string };
export type Msg =
  | { role: 'user'; content: string }
  | { role: 'assistant'; text: string; calls: Call[]; raw?: { provider: ProviderName; content: unknown } }
  | { role: 'tool'; results: { id: string; content: string; error: boolean }[] };
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type Turn = {
  text: string;
  calls: Call[];
  stop: 'end' | 'tool' | 'length' | 'refusal';
  usage: Usage;
  model: string;
  costUsd: number;
  raw?: { provider: ProviderName; content: unknown };
};
export type Ask = {
  system: string;
  messages: Msg[];
  tools: ToolDef[];
  maxTokens: number;
  effort: 'low' | 'medium' | 'high';
  /** Set to stream: called with each piece of answer text as it arrives */
  onText?: (text: string) => void;
  /** Aborted when the person stops waiting, e.g. closes the chat */
  signal?: AbortSignal;
};

/** Rate-limited, down or returned nothing useful: the caller moves on to the next model */
export class ProviderBusy extends Error {}

export type Provider = { name: ProviderName; paid: boolean; complete: (ask: Ask) => Promise<Turn> };

/** Not worth trying another model: the key or the request itself is wrong */
const setupError = (who: string, status: number | undefined) => {
  logger.error({ status }, `${who} refused the request`);
  return new AppError('UNAVAILABLE', 'Abi could not reach its AI service. Ask your system administrator to check the AI keys.');
};

/* ---------------------------------------------------------------- OpenRouter (free) */

// OpenRouter tries these in order within one request; the small list ends on a large model, so a
// small question the small models cannot take still gets answered without a second request
const FREE_MODELS: Record<Tier, string[]> = {
  small: ['nvidia/nemotron-3.5-lightning:free', 'google/gemma-4-31b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  large: ['nvidia/nemotron-3-ultra-550b-a55b:free', 'z-ai/glm-5.3:free', 'nvidia/nemotron-3.5-super-vl:free'],
};

/** Free model names change often; OPENROUTER_SMALL_MODELS / OPENROUTER_LARGE_MODELS override the lists */
const freeModels = (tier: Tier) => {
  const custom = process.env[`OPENROUTER_${tier.toUpperCase()}_MODELS`]?.split(',').map((m) => m.trim()).filter(Boolean);
  return custom?.length ? custom : FREE_MODELS[tier];
};

/*
 * After a rate limit, free models are skipped until the limit resets, so later questions do not
 * spend requests (or time) on calls that will fail anyway.
 */
let freePausedUntil = 0;
const pauseFree = (res: Response) => {
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  // Without a reset time it may be one busy upstream model, so only back off briefly
  freePausedUntil = reset > Date.now() ? Math.min(reset, Date.now() + 24 * 3600_000) : Date.now() + 60_000;
};

type OpenAiMessage = Record<string, unknown>;

const toOpenAi = (system: string, messages: Msg[]): OpenAiMessage[] => [
  { role: 'system', content: system },
  ...messages.flatMap((m): OpenAiMessage[] => {
    if (m.role === 'user') return [{ role: 'user', content: m.content }];
    if (m.role === 'tool') return m.results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.content }));
    return [
      {
        role: 'assistant',
        content: m.text || null,
        ...(m.calls.length
          ? { tool_calls: m.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) }
          : {}),
      },
    ];
  }),
];

type OpenAiToolCall = { id?: string; function?: { name?: string; arguments?: string } };
type OpenAiResponse = {
  model?: string;
  error?: { code?: number | string; message?: string };
  choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: OpenAiToolCall[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
};

type StreamChunk = {
  model?: string;
  error?: { code?: number | string; message?: string };
  usage?: OpenAiResponse['usage'];
  choices?: { finish_reason?: string | null; delta?: { content?: string | null; tool_calls?: (OpenAiToolCall & { index?: number })[] } }[];
};

/** Reads an OpenAI-style event stream into the same shape as a whole response, passing text on as it comes. */
const readStream = async (res: Response, onText: (text: string) => void): Promise<OpenAiResponse> => {
  const out: OpenAiResponse = {};
  let content = '';
  let finish: string | undefined;
  const calls: OpenAiToolCall[] = [];
  const take = (chunk: StreamChunk) => {
    if (chunk.error) out.error = chunk.error;
    if (chunk.model) out.model = chunk.model;
    if (chunk.usage) out.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    if (choice.delta?.content) {
      content += choice.delta.content;
      onText(choice.delta.content);
    }
    for (const tc of choice.delta?.tool_calls ?? []) {
      // Some backends leave out the index and send each call whole; a new id then means a new call
      const last = calls.length - 1;
      const slot = tc.index ?? (tc.id && calls[last]?.id && calls[last]!.id !== tc.id ? last + 1 : Math.max(last, 0));
      const at = (calls[slot] ??= { function: { name: '', arguments: '' } });
      if (tc.id) at.id = tc.id;
      if (tc.function?.name && !at.function!.name) at.function!.name = tc.function.name;
      if (tc.function?.arguments) at.function!.arguments += tc.function.arguments;
    }
  };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      // Comment lines keep the connection open while a model is queued
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      try {
        take(JSON.parse(data) as StreamChunk);
      } catch {
        // A partial or garbled event is skipped
      }
    }
  }
  if (content || calls.length || finish) out.choices = [{ finish_reason: finish, message: { content, tool_calls: calls.filter(Boolean) } }];
  return out;
};

const parseArgs = (raw: string | undefined): Pick<Call, 'input' | 'bad'> => {
  try {
    const input = JSON.parse(raw?.trim() || '{}');
    return input && typeof input === 'object' && !Array.isArray(input) ? { input } : { input: {}, bad: 'Arguments must be a JSON object' };
  } catch {
    return { input: {}, bad: 'Arguments were not valid JSON' };
  }
};

const openRouter = (tier: Tier): Provider => ({
  name: 'openrouter',
  paid: false,
  complete: async (ask) => {
    if (Date.now() < freePausedUntil) throw new ProviderBusy('Free models are rate-limited for now');
    const base = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
    let res: Response;
    try {
      res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          models: freeModels(tier),
          messages: toOpenAi(ask.system, ask.messages),
          // Some endpoints reject an empty tool list
          ...(ask.tools.length ? { tools: ask.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) } : {}),
          max_tokens: ask.maxTokens,
          reasoning: { effort: ask.effort, exclude: true },
          ...(ask.onText ? { stream: true } : {}),
          // Some free endpoints keep prompts; a site can refuse those at the cost of fewer free models
          ...(process.env.OPENROUTER_DENY_DATA_COLLECTION === 'true' ? { provider: { data_collection: 'deny' } } : {}),
        }),
        signal: ask.signal ? AbortSignal.any([ask.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
      });
    } catch (err) {
      throw new ProviderBusy(`OpenRouter unreachable: ${(err as Error).message}`);
    }
    // A bad key, model name or request will not fix itself by waiting
    if ([400, 401, 403, 404, 422].includes(res.status)) throw setupError('OpenRouter', res.status);
    if (res.status === 429 || res.status === 402) pauseFree(res);
    const streamed = ask.onText && res.ok && res.headers.get('content-type')?.includes('text/event-stream');
    let body: OpenAiResponse;
    try {
      body = streamed ? await readStream(res, ask.onText!) : ((await res.json().catch(() => ({}))) as OpenAiResponse);
    } catch (err) {
      // The connection dropped or timed out partway through the answer
      throw new ProviderBusy(`OpenRouter stream broke: ${(err as Error).message}`);
    }
    const choice = body.choices?.[0];
    if (!res.ok || body.error || !choice?.message) throw new ProviderBusy(`OpenRouter ${res.status}: ${body.error?.message ?? 'no answer'}`);
    const calls = (choice.message.tool_calls ?? []).map((tc, i) => ({ id: tc.id || `call_${i}`, name: tc.function?.name ?? '', ...parseArgs(tc.function?.arguments) }));
    const text = (choice.message.content ?? '').trim();
    // Free models now and then send back nothing at all; treat that like a busy model
    if (!text && !calls.length) throw new ProviderBusy('OpenRouter returned an empty answer');
    const cached = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      text,
      calls,
      stop: calls.length ? 'tool' : choice.finish_reason === 'length' ? 'length' : choice.finish_reason === 'content_filter' ? 'refusal' : 'end',
      usage: { input: (body.usage?.prompt_tokens ?? 0) - cached, output: body.usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 },
      model: body.model ?? freeModels(tier)[0]!,
      costUsd: 0,
    };
  },
});

/* ---------------------------------------------------------------- Claude (paid) */

export const CLAUDE_MODELS: Record<Tier, string> = { small: 'claude-haiku-5-5', large: 'claude-sonnet-5-5' };

// USD per million tokens; cache writes cost 1.25x input and cache reads a tenth of it unless listed
type Price = { input: number; output: number; cacheRead?: number; long?: { over: number; input: number; output: number } };
const SONNET_PRICE: Price = { input: 2, output: 10, cacheRead: 0.1 };
const PRICES: Record<string, Price> = {
  // Haiku charges five times as much once a prompt passes 100K tokens
  [CLAUDE_MODELS.small]: { input: 0.1, output: 0.5, long: { over: 100_000, input: 0.5, output: 2.5 } },
  [CLAUDE_MODELS.large]: SONNET_PRICE,
};

/** An unlisted Claude model is priced like Sonnet to stay safe */
export const claudeCost = (model: string, u: Usage) => {
  const listed = PRICES[model] ?? SONNET_PRICE;
  const p = listed.long && u.input + u.cacheRead + u.cacheWrite > listed.long.over ? { ...listed, ...listed.long } : listed;
  return (u.input * p.input + u.cacheWrite * p.input * 1.25 + u.cacheRead * (p.cacheRead ?? p.input / 10) + u.output * p.output) / 1_000_000;
};

let anthropicClient: Anthropic | null = null;

// Other providers' call ids may hold characters Claude refuses; both sides of a call must map the same way
const claudeId = (id: string) => id.replace(/[^\w-]/g, '_');

const toAnthropic = (messages: Msg[]): Anthropic.Beta.BetaMessageParam[] =>
  messages.map((m): Anthropic.Beta.BetaMessageParam => {
    if (m.role === 'user') return { role: 'user', content: m.content };
    if (m.role === 'tool') {
      return { role: 'user', content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: claudeId(r.id), content: r.content, is_error: r.error || undefined })) };
    }
    // Claude's own turns go back unchanged, thinking blocks included
    if (m.raw?.provider === 'anthropic') return { role: 'assistant', content: m.raw.content as Anthropic.Beta.BetaContentBlockParam[] };
    return {
      role: 'assistant',
      content: [
        ...(m.text ? [{ type: 'text' as const, text: m.text }] : []),
        ...m.calls.map((c) => ({ type: 'tool_use' as const, id: claudeId(c.id), name: c.name, input: c.input })),
      ],
    };
  });

const TRANSIENT = (status: number | undefined) => status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;

const claude = (tier: Tier): Provider => ({
  name: 'anthropic',
  paid: true,
  complete: async (ask) => {
    anthropicClient ??= new Anthropic({ maxRetries: 2 });
    let response: Anthropic.Beta.BetaMessage;
    try {
      // Streamed so long reports are not cut off by the SDK's request timeout
      const stream = anthropicClient.beta.messages.stream(
        {
          model: CLAUDE_MODELS[tier],
          max_tokens: ask.maxTokens,
          system: ask.system,
          ...(ask.tools.length ? { tools: ask.tools as Anthropic.Beta.BetaTool[] } : {}),
          messages: toAnthropic(ask.messages),
          output_config: { effort: ask.effort },
          // Caches the system prompt and tool list, which stay the same from call to call
          cache_control: { type: 'ephemeral' },
          // Haiku has no server-side fallback; Sonnet falls back when it declines
          ...(tier === 'large' ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        },
        { signal: ask.signal },
      );
      if (ask.onText) stream.on('text', ask.onText);
      response = await stream.finalMessage();
    } catch (err) {
      if (err instanceof Anthropic.APIError) {
        if (!TRANSIENT(err.status)) throw setupError('Claude', err.status);
        throw new ProviderBusy(`Claude ${err.status ?? 'unreachable'}`);
      }
      throw err;
    }
    const calls = response.content
      .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    const stop = { tool_use: 'tool', max_tokens: 'length', refusal: 'refusal' } as const;
    const usage = {
      input: response.usage.input_tokens,
      output: response.usage.output_tokens,
      cacheRead: response.usage.cache_read_input_tokens ?? 0,
      cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
    };
    const model = response.model ?? CLAUDE_MODELS[tier];
    return {
      text,
      calls,
      stop: stop[response.stop_reason as keyof typeof stop] ?? 'end',
      usage,
      model,
      costUsd: claudeCost(model, usage),
      raw: { provider: 'anthropic', content: response.content },
    };
  },
});

/* ---------------------------------------------------------------- choosing */

export const hasFree = () => !!process.env.OPENROUTER_API_KEY;
export const hasClaude = () => !!process.env.ANTHROPIC_API_KEY;

/** The keys live only in the server environment; they are never stored, logged or sent to the browser. */
export const aiConfigured = () => hasFree() || hasClaude();

/** Models to try, in order: free first; Claude last, and the caller only uses it while a paid budget is left */
export const providersFor = (tier: Tier): Provider[] => [...(hasFree() ? [openRouter(tier)] : []), ...(hasClaude() ? [claude(tier)] : [])];
