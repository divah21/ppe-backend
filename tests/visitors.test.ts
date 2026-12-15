import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { models, sequelize } from '../src/core/db';
import { inTransaction } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { departmentLocation } from '../src/modules/department-stock/store';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
let storeLine: string;
const URL = '/api/v2/visitors';
const REQUESTS = '/api/v2/requests';

const lineQuantity = async () =>
  Number((await sequelize.query<{ quantity: number }>(`SELECT quantity FROM department_stocks WHERE id = :id`, { replacements: { id: storeLine }, type: QueryTypes.SELECT }))[0]!.quantity);

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
  const store = await inTransaction((t) => departmentLocation(t, w.a.department.id));
  const [row] = await sequelize.query<{ id: string }>(
    `INSERT INTO department_stocks (id, location_id, ppe_item_id, quantity, unit_cost) VALUES (gen_random_uuid(), :store, :item, 3, 2.5) RETURNING id`,
    { replacements: { store: store!.id, item: w.ppe.gloves.id }, type: QueryTypes.SELECT }
  );
  storeLine = row!.id;
});
afterAll(() => w.cleanup());

describe('visitor PPE', () => {
  let visitorId: string;
  let storeIssue: string;

  it('issues what the department store holds at once and sends the rest to Stores', async () => {
    const res = await write(w.agents.deptRep, 'post', `${URL}/issue`).send({
      visitor: { name: 'Ada Visitor', company: 'Acme Audit', idNumber: '0771 000 000' },
      items: [
        { ppeItemId: w.ppe.gloves.id, quantity: 5 },
        { ppeItemId: w.ppe.helmet.id, quantity: 1 },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    visitorId = res.body.data.visitorId;
    storeIssue = res.body.data.issued[0].allocationId;
    expect(res.body.data.issued).toEqual([expect.objectContaining({ ppeItemId: w.ppe.gloves.id, quantity: 3 })]);
    expect(res.body.data.owed).toEqual([
      expect.objectContaining({ ppeItemId: w.ppe.gloves.id, quantity: 2 }),
      expect.objectContaining({ ppeItemId: w.ppe.helmet.id, quantity: 1 }),
    ]);
    expect(await lineQuantity()).toBe(0);
    const [scope] = await sequelize.query<{ department_id: string }>(`SELECT department_id FROM allocations WHERE id = :id`, {
      replacements: { id: storeIssue },
      type: QueryTypes.SELECT,
    });
    expect(scope!.department_id).toBe(w.a.department.id);

    const request = await w.agents.stores.get(`${REQUESTS}/${res.body.data.requestId}`);
    expect(request.body.data).toMatchObject({ status: 'stores-review', isEmergencyVisitor: true, visitor: { name: 'Ada Visitor', company: 'Acme Audit' } });
    expect((await write(w.agents.stores, 'post', `${REQUESTS}/${res.body.data.requestId}/approve`).send({})).status).toBe(200);
    const gloves = request.body.data.items.find((i: { ppeItem: { id: string } }) => i.ppeItem.id === w.ppe.gloves.id);
    const fulfilled = await write(w.agents.stores, 'post', `${REQUESTS}/${res.body.data.requestId}/fulfil`).send({
      items: [{ requestItemId: gloves.id, stockId: w.stock.gloves.id, quantity: 2 }],
    });
    expect(fulfilled.status, JSON.stringify(fulfilled.body)).toBe(200);
    expect(await models.Allocation.count({ where: { visitorId } })).toBe(2);
  });

  it('remembers the visitor for the next issue', async () => {
    const found = await w.agents.hod.get(URL).query({ q: 'acme' });
    expect(found.body.data).toEqual([expect.objectContaining({ id: visitorId, name: 'Ada Visitor', idNumber: '0771 000 000' })]);
    expect((await w.agents.hodB.get(URL).query({ q: 'acme' })).body.data).toEqual([]);
    const again = await write(w.agents.sectionRep, 'post', `${URL}/issue`).send({ visitorId, items: [{ ppeItemId: w.ppe.helmet.id, quantity: 1 }] });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data.visitorId).toBe(visitorId);
    const [{ n }] = await sequelize.query<{ n: string }>(`SELECT COUNT(*) AS n FROM visitors WHERE id = :id`, { replacements: { id: visitorId }, type: QueryTypes.SELECT });
    expect(Number(n)).toBe(1);
    expect((await write(w.agents.stores, 'post', `${URL}/issue`).send({ visitorId, items: [{ ppeItemId: w.ppe.helmet.id, quantity: 1 }] })).status).toBe(403);
  });

  it('lists visitor issues apart and takes good returns back to the store', async () => {
    const list = await w.agents.sheq.get(`${URL}/issues`).query({ q: 'Ada', open: 'true' });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data).toContainEqual(expect.objectContaining({ id: storeIssue, store: `${w.a.department.name} store`, returned: false }));

    expect((await write(w.agents.hodB, 'post', `${URL}/issues/${storeIssue}/return`).send({ condition: 'good' })).status).toBe(404);
    const back = await write(w.agents.deptRep, 'post', `${URL}/issues/${storeIssue}/return`).send({ condition: 'good' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await lineQuantity()).toBe(3);
    expect((await write(w.agents.deptRep, 'post', `${URL}/issues/${storeIssue}/return`).send({ condition: 'good' })).status).toBe(409);

    const open = await w.agents.sheq.get(`${URL}/issues`).query({ q: 'Ada', open: 'true' });
    expect(open.body.data.map((r: { id: string }) => r.id)).not.toContain(storeIssue);
  });
});
