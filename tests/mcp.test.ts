import { QueryTypes } from 'sequelize';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { revokeUserSessions } from '../src/core/sessions';
import { SHOWN } from '../src/modules/mcp/tokens';
import { prepareV2 } from '../src/v2';
import { app, write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/mcp';

/** Admins switch the assistant on through the normal account update */
const setAi = async (userId: string, enabled: boolean) => {
  const u = (await w.agents.admin.get(`/api/v2/users/${userId}`)).body.data;
  const res = await write(w.agents.admin, 'put', `/api/v2/users/${userId}`).send({
    username: u.username,
    roleId: u.role.id,
    departmentId: u.managedDepartment?.id ?? null,
    sectionId: u.managedSection?.id ?? null,
    isActive: u.isActive,
    aiEnabled: enabled,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

let id = 0;
const rpc = (token: string | null, method: string, params: Record<string, unknown> = {}) => {
  const req = request(app)
    .post(URL)
    .set('Accept', 'application/json, text/event-stream')
    .set('Content-Type', 'application/json')
    .set('MCP-Protocol-Version', '2025-06-18');
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send({ jsonrpc: '2.0', id: ++id, method, params });
};

beforeAll(async () => {
  await prepareV2();
  await models.Setting.upsert({ category: 'features', key: 'aiAssistant', value: 'true', valueType: 'boolean' });
  w = await createRequestWorld();
  await setAi(w.users.stores.id, true);
});

afterAll(async () => {
  await sequelize.query(`DELETE FROM mcp_tokens WHERE user_id = :id`, { replacements: { id: w.users.stores.id } });
  await w.cleanup();
});

describe('MCP server', () => {
  let token: string;

  it('issues a personal token once and lists only its prefix', async () => {
    expect((await write(w.agents.hod, 'post', `${URL}/tokens`).send({ name: 'Claude Desktop' })).status).toBe(403);

    const res = await write(w.agents.stores, 'post', `${URL}/tokens`).send({ name: 'Claude Desktop' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    token = res.body.data.token;
    expect(token).toMatch(/^ppe_pat_/);

    const list = (await w.agents.stores.get(`${URL}/tokens`)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Claude Desktop', prefix: token.slice(0, SHOWN) });
    expect(JSON.stringify(list)).not.toContain(token);
    const [stored] = await sequelize.query<{ token_hash: string }>(`SELECT token_hash FROM mcp_tokens WHERE id = :id`, {
      replacements: { id: list[0].id },
      type: QueryTypes.SELECT,
    });
    expect(stored!.token_hash).not.toContain(token.slice(8));
  });

  it('refuses requests without a valid token', async () => {
    expect((await rpc(null, 'tools/list')).status).toBe(401);
    expect((await rpc('ppe_pat_not-a-real-token', 'tools/list')).status).toBe(401);
    expect((await request(app).get(URL)).status).toBe(405);
  });

  it('serves the assistant tools with the token owner’s access, and audits each call', async () => {
    const init = await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    expect(init.status, init.text).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('ppe-system');

    const list = await rpc(token, 'tools/list');
    const names = list.body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain('stock_levels');
    expect(names).not.toContain('anomaly_flags');
    expect(list.body.result.tools[0].annotations).toMatchObject({ readOnlyHint: true });

    const call = await rpc(token, 'tools/call', { name: 'stock_levels', arguments: { q: w.ppe.gloves.name } });
    expect(call.status).toBe(200);
    expect(call.body.result.isError).toBe(false);
    expect(call.body.result.content[0].text).toContain(w.ppe.gloves.name);

    const bad = await rpc(token, 'tools/call', { name: 'employee_transcript', arguments: { employeeId: 'nope' } });
    expect(bad.body.result.isError).toBe(true);

    const audited = await models.AuditLog.count({ where: { userId: w.users.stores.id, action: 'MCP_TOOL' } });
    expect(audited).toBe(2);
  });

  it('ends tokens when the owner loses Ask PPE, revokes one, or is reset', async () => {
    const fresh = async () => (await write(w.agents.stores, 'post', `${URL}/tokens`).send({ name: 'Laptop' })).body.data.token as string;

    await setAi(w.users.stores.id, false);
    expect((await rpc(token, 'tools/list')).status).toBe(401);
    await setAi(w.users.stores.id, true);
    // Switching it back on does not bring old tokens back
    expect((await rpc(token, 'tools/list')).status).toBe(401);

    const second = await fresh();
    expect((await rpc(second, 'tools/list')).status).toBe(200);
    const [{ id: tokenId }] = (await w.agents.stores.get(`${URL}/tokens`)).body.data;
    expect((await write(w.agents.stores, 'delete', `${URL}/tokens/${tokenId}`)).status).toBe(200);
    expect((await write(w.agents.stores, 'delete', `${URL}/tokens/${tokenId}`)).status).toBe(404);
    expect((await rpc(second, 'tools/list')).status).toBe(401);

    const third = await fresh();
    await models.User.update({ mustChangePassword: true }, { where: { id: w.users.stores.id } });
    expect((await rpc(third, 'tools/list')).status).toBe(403);
    await models.User.update({ mustChangePassword: false }, { where: { id: w.users.stores.id } });
    await revokeUserSessions(w.users.stores.id);
    expect((await rpc(third, 'tools/list')).status).toBe(401);
  });
});
