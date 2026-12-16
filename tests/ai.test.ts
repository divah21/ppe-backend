import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadUser, toAuthContext } from '../src/core/auth';
import { models, sequelize } from '../src/core/db';
import { TOOLS, runTool } from '../src/modules/ai/tools';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

/*
 * The assistant talks to a fake Messages API on localhost, so no key or network is needed and
 * every request it makes can be inspected.
 */
type Call = { path: string; headers: IncomingHttpHeaders; body: Record<string, any> };

let w: RequestWorld;
let server: Server;
const calls: Call[] = [];
let search = 'glove';
const saved = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
const URL = '/api/v2/ai';
const REPORT = '# Failure investigation\n\nGloves fail early.\n\n## Figures\n\n| Item | Early |\n|---|---|\n| Gloves | **3** |\n\n- Quarantine batch B-1\n1. Claim from supplier';

const message = (model: string, content: unknown[], stop: string) => ({
  id: `msg_${calls.length}`,
  type: 'message',
  role: 'assistant',
  model,
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});

const reply = (body: Record<string, any>) => {
  const last = body.messages[body.messages.length - 1];
  const answered = Array.isArray(last.content) && last.content.some((b: { type: string }) => b.type === 'tool_result');
  if (!answered) return message(body.model, [{ type: 'tool_use', id: 'toolu_1', name: 'stock_levels', input: { q: search } }], 'tool_use');
  if (body.model !== 'claude-sonnet-5-5') return message(body.model, [{ type: 'text', text: 'You have gloves in stock.' }], 'end_turn');
  // A brief that mentions "endless" runs out of room partway through
  const cut = JSON.stringify(body.messages[0]).includes('endless');
  return message(body.model, [{ type: 'text', text: cut ? REPORT.slice(0, 40) : REPORT }], cut ? 'max_tokens' : 'end_turn');
};

/** Reports are written in the background; wait until this one settles */
const settled = async (id: string) => {
  for (let i = 0; i < 50; i++) {
    const res = await w.agents.stores.get(`${URL}/reports/${id}`);
    if (res.body.data?.status !== 'writing') return res.body.data;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('report never finished');
};

/** Replays a finished message as the server-sent events the SDK's stream expects */
const sse = (m: ReturnType<typeof message>) => {
  const events: Array<[string, unknown]> = [['message_start', { type: 'message_start', message: { ...m, content: [], stop_reason: null } }]];
  m.content.forEach((block: any, index) => {
    if (block.type === 'text') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }]);
    } else {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { ...block, input: {} } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }]);
    }
    events.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: m.stop_reason, stop_sequence: null }, usage: m.usage }]);
  events.push(['message_stop', { type: 'message_stop' }]);
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
};

/** Admins switch the assistant on through the normal account update */
const enable = async (userId: string, enabled = true, agent = w.agents.admin) => {
  const u = (await w.agents.admin.get(`/api/v2/users/${userId}`)).body.data;
  return write(agent, 'put', `/api/v2/users/${userId}`).send({
    username: u.username,
    roleId: u.role.id,
    departmentId: u.managedDepartment?.id ?? null,
    sectionId: u.managedSection?.id ?? null,
    isActive: u.isActive,
    aiEnabled: enabled,
  });
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls.push({ path: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse(reply(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await prepareV2();
  // The switch is read once and cached for 30 seconds, which covers this file
  await models.Setting.upsert({ category: 'features', key: 'aiAssistant', value: 'true', valueType: 'boolean' });
  w = await createRequestWorld();
  search = w.ppe.gloves.name as string;
});

afterAll(async () => {
  process.env.ANTHROPIC_API_KEY = saved.key;
  process.env.ANTHROPIC_BASE_URL = saved.base;
  if (saved.base === undefined) delete process.env.ANTHROPIC_BASE_URL;
  await sequelize.query(`DELETE FROM ai_usage WHERE user_id = :id`, { replacements: { id: w.users.stores.id } });
  await sequelize.query(`DELETE FROM ai_reports WHERE user_id = :id`, { replacements: { id: w.users.stores.id } });
  await w.cleanup();
  await new Promise((resolve) => server.close(resolve));
});

describe('AI assistant', () => {
  it('is only for Admin, Stores and SHEQ users an admin has switched on', async () => {
    expect((await w.agents.hod.get(`${URL}/status`)).status).toBe(403);
    const status = await w.agents.stores.get(`${URL}/status`);
    expect(status.body.data).toMatchObject({ enabled: false, configured: true, budgetUsd: 5 });
    expect((await write(w.agents.stores, 'post', `${URL}/chat`).send({ messages: [{ role: 'user', content: 'Gloves?' }] })).status).toBe(403);

    expect((await enable(w.users.hod.id)).status).toBe(422);
    expect((await enable(w.users.stores.id, true, w.agents.stores)).status).toBe(403);
    expect((await enable(w.users.stores.id)).status).toBe(200);
  });

  it('answers from read-only lookups run with the user’s own access', async () => {
    calls.length = 0;
    const res = await write(w.agents.stores, 'post', `${URL}/chat`).send({ messages: [{ role: 'user', content: 'How many gloves do we have?' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ text: 'You have gloves in stock.', steps: ['Stock levels'] });

    const [first, second] = calls;
    expect(first!.body).toMatchObject({ model: 'claude-haiku-5-5', output_config: { effort: 'low' }, cache_control: { type: 'ephemeral' } });
    expect(first!.body.tools.map((t: { name: string }) => t.name)).toContain('stock_levels');
    // Spend is off for SHEQ by default, but Stores sees it; anomaly flags are SHEQ's
    expect(first!.body.tools.map((t: { name: string }) => t.name)).not.toContain('anomaly_flags');
    const result = second!.body.messages.at(-1).content[0];
    expect(result).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    expect(result.content).toContain(w.ppe.gloves.name);

    const [usage] = await sequelize.query<{ n: string; cost: string }>(`SELECT COUNT(*) AS n, SUM(cost_usd) AS cost FROM ai_usage WHERE user_id = :id`, {
      replacements: { id: w.users.stores.id },
      type: 'SELECT' as never,
    });
    expect(Number(usage!.n)).toBe(2);
    expect(Number(usage!.cost)).toBeGreaterThan(0);
  });

  it('writes a report with Sonnet and downloads it as Word or PDF', async () => {
    calls.length = 0;
    const res = await write(w.agents.stores, 'post', `${URL}/reports`).send({ template: 'failures', from: '2026-01-01', to: '2026-12-31' });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.data).toMatchObject({ title: 'Failure investigation report', status: 'writing' });
    const done = await settled(res.body.data.id);
    expect(done, JSON.stringify(done)).toMatchObject({ status: 'ready', markdown: REPORT });
    expect(calls[0]!.body).toMatchObject({ model: 'claude-sonnet-5-5', fallbacks: 'default' });
    expect(String(calls[0]!.headers['anthropic-beta'])).toContain('server-side-fallback-2026-07-01');

    const id = res.body.data.id;
    expect((await w.agents.stores.get(`${URL}/reports`)).body.data.map((r: { id: string }) => r.id)).toContain(id);
    expect((await w.agents.sheq.get(`${URL}/reports/${id}`)).status).toBe(403);

    const docx = await w.agents.stores.get(`${URL}/reports/${id}/download`).query({ format: 'docx' }).buffer(true);
    expect(docx.status).toBe(200);
    expect(docx.headers['content-type']).toContain('wordprocessingml');
    const pdf = await w.agents.stores.get(`${URL}/reports/${id}/download`).query({ format: 'pdf' }).buffer(true);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
  });

  it('marks a report that ran out of room as failed instead of saving half of it', async () => {
    const res = await write(w.agents.stores, 'post', `${URL}/reports`).send({ template: 'custom', from: '2026-01-01', to: '2026-12-31', brief: 'An endless list of everything' });
    expect(res.status).toBe(202);
    const report = await settled(res.body.data.id);
    expect(report).toMatchObject({ status: 'failed', markdown: '' });
    expect((await w.agents.stores.get(`${URL}/reports/${report.id}/download`)).status).toBe(409);
  });

  it('only accepts a conversation that starts and ends with a question', async () => {
    const res = await write(w.agents.stores, 'post', `${URL}/chat`).send({
      messages: [
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: 'And now?' },
      ],
    });
    expect(res.status).toBe(422);
  });

  it('refuses once the month’s budget is spent', async () => {
    await sequelize.query(`INSERT INTO ai_usage (user_id, kind, model, cost_usd) VALUES (:id, 'chat', 'claude-haiku-5-5', 10)`, {
      replacements: { id: w.users.stores.id },
    });
    calls.length = 0;
    const res = await write(w.agents.stores, 'post', `${URL}/chat`).send({ messages: [{ role: 'user', content: 'Gloves?' }] });
    expect(res.status).toBe(429);
    expect(calls).toHaveLength(0);
  });

  it('shows admins what each person has spent', async () => {
    const res = await w.agents.admin.get(`${URL}/usage`);
    expect(res.status).toBe(200);
    expect(res.body.data.find((u: { userId: string }) => u.userId === w.users.stores.id)).toMatchObject({ aiEnabled: true });
  });

  it('runs every lookup tool against the real services', async () => {
    const auth = toAuthContext(await loadUser(w.users.admin.id), 'test');
    const inputs: Record<string, object> = {
      employee_transcript: { employeeId: w.employees.empA1.id },
      premature_failures: { groupBy: 'batch' },
      search_employees: { q: 'a' },
    };
    for (const tool of TOOLS) {
      const result = await runTool(TOOLS, auth, tool.name, inputs[tool.name] ?? {});
      expect(result.error, `${tool.name}: ${result.content}`).toBe(false);
    }
  });
});
