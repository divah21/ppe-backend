import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { signIn, write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
let own: Record<'sectionRep' | 'hod' | 'stores', { id: string }>;
let storesPeer: Awaited<ReturnType<typeof signIn>>;
const URL = '/api/v2/requests';
type Agent = RequestWorld['agents'][keyof RequestWorld['agents']];

const act = (agent: Agent, id: string, action: string, body: object = {}) => write(agent, 'post', `${URL}/${id}/${action}`).send(body);
const raiseFor = async (employeeId: string) => {
  const res = await write(w.agents.sectionRep, 'post', URL).send({
    employeeId,
    requestType: 'new',
    items: [{ ppeItemId: w.ppe.gloves.id, quantity: 1 }],
  });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; status: string; ownRequest: boolean; allowedActions: string[] };
};
const row = async (id: string) => (await models.Request.findByPk(id))!;

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
  // Each role's account linked to an employee record of its own
  own = {
    sectionRep: await w.fx.employee(w.a.section.id),
    hod: await w.fx.employee(w.a.section.id),
    stores: await w.fx.employee(w.a.section.id),
  };
  for (const key of Object.keys(own) as Array<keyof typeof own>) {
    await models.User.update({ employeeId: own[key].id }, { where: { id: w.users[key].id } });
  }
  storesPeer = await signIn((await w.fx.user('stores')).username);
});

afterAll(async () => {
  const ids = Object.values(own).map((e) => e.id);
  const mine = 'SELECT id FROM requests WHERE employee_id IN (:ids)';
  await sequelize.query(`DELETE FROM allocations WHERE employee_id IN (:ids)`, { replacements: { ids } });
  await sequelize.query(`DELETE FROM request_items WHERE request_id IN (${mine})`, { replacements: { ids } });
  await sequelize.query(`DELETE FROM requests WHERE id IN (${mine})`, { replacements: { ids } });
  await models.User.update({ employeeId: null }, { where: { id: Object.keys(own).map((k) => w.users[k as keyof typeof own].id) } });
  await w.cleanup();
});

describe('nobody approves their own request', () => {
  it("a section rep's own request skips their stage and goes to the HOD", async () => {
    const r = await raiseFor(own.sectionRep.id);
    expect(r).toMatchObject({ status: 'hod-review', ownRequest: true, allowedActions: [] });
    const saved = await row(r.id);
    expect(saved.sectionRepApproverId).toBeNull();
    expect(saved.sectionRepComment).toBe('Section rep’s own request');
    expect(saved.sectionRepApprovalDate).toBeTruthy();
  });

  it("a section rep's own request skips their stage whoever raised it", async () => {
    const res = await write(w.agents.sectionRepPeer, 'post', URL).send({
      employeeId: own.sectionRep.id,
      requestType: 'new',
      items: [{ ppeItemId: w.ppe.gloves.id, quantity: 1 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('hod-review');
  });

  it("an HOD's own request skips the HOD stage and goes to Stores", async () => {
    const r = await raiseFor(own.hod.id);
    expect(r.status).toBe('pending');
    const res = await act(w.agents.sectionRep, r.id, 'approve');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('stores-review');
    const saved = await row(r.id);
    expect(saved.hodApproverId).toBeNull();
    expect(saved.hodComment).toBe('HOD’s own request');
  });

  it('Stores cannot approve or issue their own request; another Stores user does', async () => {
    const r = await raiseFor(own.stores.id);
    expect((await act(w.agents.sectionRep, r.id, 'approve')).status).toBe(200);
    expect((await act(w.agents.hod, r.id, 'approve')).status).toBe(200);

    const mine = await w.agents.stores.get(URL).query({ view: 'mine' });
    expect(mine.body.data.map((x: { id: string }) => x.id)).not.toContain(r.id);
    const detail = await w.agents.stores.get(`${URL}/${r.id}`);
    expect(detail.body.data).toMatchObject({ ownRequest: true, allowedActions: [] });

    expect((await act(w.agents.stores, r.id, 'approve')).status).toBe(403);
    expect((await act(w.agents.stores, r.id, 'reject', { reason: 'mine' })).status).toBe(403);
    expect((await act(storesPeer, r.id, 'approve')).status).toBe(200);

    const items = await models.RequestItem.findAll({ where: { requestId: r.id } });
    const issue = { items: items.map((i) => ({ requestItemId: i.id, stockId: w.stock.gloves.id, quantity: 1, issued: 0 })) };
    expect((await act(w.agents.stores, r.id, 'fulfil', issue)).status).toBe(403);
    expect((await row(r.id)).status).toBe('approved');
  });

  it('Stores cannot renew PPE issued to themselves', async () => {
    const allocation = await w.fx.make('Allocation', { employeeId: own.stores.id, ppeItemId: w.ppe.gloves.id, quantity: 1, issueDate: new Date() });
    const res = await write(w.agents.stores, 'post', `/api/v2/allocations/${allocation.id}/renew`).send({ stockId: w.stock.gloves.id });
    expect(res.status).toBe(403);
    expect((await models.Allocation.findByPk(allocation.id))!.status).toBe('active');
  });
});
