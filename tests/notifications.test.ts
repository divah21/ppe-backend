import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { models } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';


let w: RequestWorld;
const REQUESTS = '/api/v2/requests';
const URL = '/api/v2/notifications';
type Agent = RequestWorld['agents'][keyof RequestWorld['agents']];
type Notice = { id: string; type: string; title: string; body: string | null; link: string; read: boolean };

/** Notices are written just after the response, so wait for the expected one to land. */
const noticeOf = (agent: Agent, type: string, requestId: string) =>
  vi.waitFor(
    async () => {
      const res = await agent.get(URL);
      const found = (res.body.data as Notice[]).find((n) => n.type === type && n.link === `/v2/requests/${requestId}`);
      if (!found) throw new Error(`no ${type} notice yet`);
      return found;
    },
    { timeout: 3000, interval: 100 }
  );

/** An approval notice is settled (marked read) once the request has moved past that approver. */
const settled = (agent: Agent, requestId: string) =>
  vi.waitFor(
    async () => {
      const found = ((await agent.get(URL)).body.data as Notice[]).find((n) => n.type === 'request.approval' && n.link === `/v2/requests/${requestId}`);
      if (!found?.read) throw new Error('approval notice still unread');
    },
    { timeout: 3000, interval: 100 }
  );

beforeAll(async () => {
  await prepareV2();
  // The switch is read once and cached for 30 seconds, which covers this file
  await models.Setting.upsert({ category: 'features', key: 'inAppNotifications', value: 'true', valueType: 'boolean' });
  w = await createRequestWorld();
});
afterAll(() => w.cleanup());

describe('in-app notifications', () => {
  let requestId: string;

  it('tells each approver when a request reaches them', async () => {
    const created = await write(w.agents.sectionRep, 'post', REQUESTS).send({
      employeeId: w.employees.empA1.id,
      requestType: 'new',
      confirmed: true,
      items: [
        { ppeItemId: w.ppe.gloves.id, quantity: 1 },
        { ppeItemId: w.ppe.helmet.id, quantity: 1 },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    requestId = created.body.data.id;
    const hod = await noticeOf(w.agents.hod, 'request.approval', requestId);
    expect(hod.title).toMatch(/needs your approval/);
    expect((await w.agents.hodB.get(URL)).body.data).toEqual([]);

    expect((await write(w.agents.hod, 'post', `${REQUESTS}/${requestId}/approve`).send({})).status).toBe(200);
    await noticeOf(w.agents.stores, 'request.approval', requestId);
    expect((await w.agents.hod.get(URL)).body.data.filter((n: Notice) => n.type === 'request.approval')).toHaveLength(1);
    await settled(w.agents.hod, requestId);
    expect((await noticeOf(w.agents.stores, 'request.approval', requestId)).read).toBe(false);
  });

  it('tells the requester about back-orders and what is ready to collect', async () => {
    expect((await write(w.agents.stores, 'post', `${REQUESTS}/${requestId}/approve`).send({})).status).toBe(200);
    await settled(w.agents.stores, requestId);
    const detail = await w.agents.stores.get(`${REQUESTS}/${requestId}`);
    const line = (id: string) => detail.body.data.items.find((i: { ppeItem: { id: string } }) => i.ppeItem.id === id).id;

    const backOrder = await write(w.agents.stores, 'post', `${REQUESTS}/${requestId}/back-order`).send({
      items: [{ requestItemId: line(w.ppe.helmet.id), backOrdered: true, note: 'Delivery next week' }],
    });
    expect(backOrder.status).toBe(200);
    const delayed = await noticeOf(w.agents.sectionRep, 'request.back-ordered', requestId);
    expect(delayed.body).toContain('Delivery next week');

    const fulfil = await write(w.agents.stores, 'post', `${REQUESTS}/${requestId}/fulfil`).send({
      items: [{ requestItemId: line(w.ppe.gloves.id), stockId: w.stock.gloves.id, quantity: 1 }],
    });
    expect(fulfil.status, JSON.stringify(fulfil.body)).toBe(200);
    const partial = await noticeOf(w.agents.sectionRep, 'request.partial', requestId);
    expect(partial.body).toMatch(/Still to come/);
    expect((await w.agents.stores.get(URL)).body.data.some((n: Notice) => n.type === 'request.partial')).toBe(false);
  });

  it('counts unread notices and marks them read only for their owner', async () => {
    const count = await w.agents.sectionRep.get(`${URL}/unread-count`);
    expect(count.body.data.unread).toBeGreaterThanOrEqual(2);
    const [first] = (await w.agents.sectionRep.get(URL).query({ unread: 'true' })).body.data as Notice[];
    expect((await write(w.agents.hod, 'post', `${URL}/${first!.id}/read`).send({})).status).toBe(404);
    const read = await write(w.agents.sectionRep, 'post', `${URL}/${first!.id}/read`).send({});
    expect(read.body.data.unread).toBe(count.body.data.unread - 1);
    expect((await write(w.agents.sectionRep, 'post', `${URL}/read-all`).send({})).body.data.unread).toBe(0);
    expect((await w.agents.sectionRep.get(`${URL}/unread-count`)).body.data.unread).toBe(0);
  });
});
