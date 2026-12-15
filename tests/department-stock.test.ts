import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { models, sequelize } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/department-stock';
const REQUESTS = '/api/v2/requests';

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
});
afterAll(() => w.cleanup());

const quantityOf = async (stockId: string) => Number((await models.Stock.findByPk(stockId))!.quantity);
const storeLine = async (ppeItemId: string) => {
  const res = await w.agents.deptRep.get(URL).query({ pageSize: 100 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.find((l: { item: { id: string } }) => l.item.id === ppeItemId) as { id: string; quantity: number; store: { name: string } } | undefined;
};

describe('department stores', () => {
  it('fills a department store from a bulk request: HOD approves, Stores transfers, nothing is issued yet', async () => {
    const before = await quantityOf(w.stock.gloves.id);
    const created = await write(w.agents.deptRep, 'post', `${URL}/requests`).send({ items: [{ ppeItemId: w.ppe.gloves.id, quantity: 10 }], comment: 'Monthly top-up' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const r = created.body.data;
    expect(r).toMatchObject({ kind: 'DEPARTMENT', status: 'hod-review', employee: null });
    expect((await w.agents.hodB.get(`${REQUESTS}/${r.id}`)).status).toBe(404);

    expect((await write(w.agents.hod, 'post', `${REQUESTS}/${r.id}/approve`).send({})).status).toBe(200);
    expect((await write(w.agents.stores, 'post', `${REQUESTS}/${r.id}/approve`).send({})).status).toBe(200);
    const fulfilled = await write(w.agents.stores, 'post', `${REQUESTS}/${r.id}/fulfil`).send({
      items: [{ requestItemId: r.items[0].id, stockId: w.stock.gloves.id, quantity: 10 }],
    });
    expect(fulfilled.status, JSON.stringify(fulfilled.body)).toBe(200);
    expect(fulfilled.body.data.status).toBe('fulfilled');
    expect(await models.Allocation.count({ where: { requestId: r.id } })).toBe(0);
    expect(await quantityOf(w.stock.gloves.id)).toBe(before - 10);

    const line = await storeLine(w.ppe.gloves.id);
    expect(line).toMatchObject({ quantity: 10, store: { name: `${w.a.department.name} store` } });
    const moves = await sequelize.query<{ quantity: number; type: string }>(
      `SELECT quantity, type FROM stock_movements WHERE request_id = :id ORDER BY quantity`,
      { replacements: { id: r.id }, type: QueryTypes.SELECT }
    );
    expect(moves).toEqual([
      { quantity: -10, type: 'TRANSFER' },
      { quantity: 10, type: 'TRANSFER' },
    ]);
  });

  it('sends an HOD’s own bulk request straight to Stores', async () => {
    const res = await write(w.agents.hod, 'post', `${URL}/requests`).send({ items: [{ ppeItemId: w.ppe.boots.id, size: '8', quantity: 2 }] });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('stores-review');
    expect((await write(w.agents.sectionRep, 'post', `${URL}/requests`).send({ items: [{ ppeItemId: w.ppe.boots.id, quantity: 1 }] })).status).toBe(403);
  });

  it('issues to an employee of the department like Stores would, and asks why when not due', async () => {
    const line = (await storeLine(w.ppe.gloves.id))!;
    const spentBefore = Number((await models.Budget.findByPk(w.budget.id))!.totalSpent);
    const issue = (items: object[], employeeId = w.employees.empA1.id) =>
      write(w.agents.deptRep, 'post', `${URL}/issue`).send({ employeeId, requestType: 'replacement', items });

    const res = await issue([{ lineId: line.id, quantity: 2 }]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const allocation = await models.Allocation.findByPk(res.body.data.issued[0].allocationId);
    expect(allocation).toMatchObject({ employeeId: w.employees.empA1.id, departmentStockId: line.id, quantity: 2, status: 'active' });
    expect((await storeLine(w.ppe.gloves.id))!.quantity).toBe(8);
    expect(Number((await models.Budget.findByPk(w.budget.id))!.totalSpent)).toBeCloseTo(spentBefore + 5);

    expect((await issue([{ lineId: line.id, quantity: 1 }])).status).toBe(422);
    const early = await issue([{ lineId: line.id, quantity: 1, reason: 'Torn on shift' }]);
    expect(early.status).toBe(200);
    expect((await models.Allocation.findByPk(allocation!.id))!.status).toBe('replaced');

    expect((await issue([{ lineId: line.id, quantity: 1 }], w.employees.empB.id)).status).toBe(404);
    expect((await issue([{ lineId: line.id, quantity: 100 }], w.employees.empA1b.id)).status).toBe(409);

    const transcript = await w.agents.sheq.get(`/api/v2/employees/${w.employees.empA1.id}/transcript`);
    expect(transcript.body.data.lines.at(-1)).toMatchObject({ store: `${w.a.department.name} store` });
  });

  it('refuses items outside the employee’s matrix', async () => {
    const [store] = await sequelize.query<{ id: string }>(`SELECT id FROM stock_locations WHERE department_id = :d`, {
      replacements: { d: w.a.department.id },
      type: QueryTypes.SELECT,
    });
    await sequelize.query(
      `INSERT INTO department_stocks (id, location_id, ppe_item_id, quantity, unit_cost) VALUES (gen_random_uuid(), :store, :item, 5, 15)`,
      { replacements: { store: store!.id, item: w.ppe.helmet.id } }
    );
    const helmet = (await storeLine(w.ppe.helmet.id))!;
    const res = await write(w.agents.deptRep, 'post', `${URL}/issue`).send({ employeeId: w.employees.empA1b.id, items: [{ lineId: helmet.id, quantity: 1 }] });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/matrix/);
  });

  it('adjusts with a reason and returns stock to Main Stores', async () => {
    const line = (await storeLine(w.ppe.gloves.id))!;
    const damaged = await write(w.agents.hod, 'post', `${URL}/${line.id}/adjust`).send({ change: -1, reasonCode: 'damage', note: 'Wet' });
    expect(damaged.status, JSON.stringify(damaged.body)).toBe(200);
    expect((await write(w.agents.hod, 'post', `${URL}/${line.id}/adjust`).send({ change: -1000, reasonCode: 'stocktake' })).status).toBe(422);
    expect((await write(w.agents.hodB, 'post', `${URL}/${line.id}/adjust`).send({ change: 1, reasonCode: 'stocktake' })).status).toBe(404);

    const main = await quantityOf(w.stock.gloves.id);
    const returned = await write(w.agents.deptRep, 'post', `${URL}/${line.id}/return`).send({ quantity: 3 });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(await quantityOf(w.stock.gloves.id)).toBe(main + 3);
    const [writeOff] = await sequelize.query<{ type: string }>(`SELECT type FROM stock_movements WHERE stock_id = :id AND reason LIKE 'damage%'`, {
      replacements: { id: line.id },
      type: QueryTypes.SELECT,
    });
    expect(writeOff?.type).toBe('WRITE_OFF');
  });

  it('lets Stores and SHEQ see every store, and keepers only their own', async () => {
    // In: the 10 transferred and the 5 helmets put straight in above; out: the three issues
    const summary = await w.agents.sheq.get(`${URL}/summary`);
    expect(summary.status).toBe(200);
    expect(summary.body.data).toContainEqual(expect.objectContaining({ department: { id: w.a.department.id, name: w.a.department.name }, receivedLast30Days: 15, issuedLast30Days: 3 }));
    expect((await w.agents.hodB.get(URL).query({ departmentId: w.a.department.id })).status).toBe(403);
    expect((await w.agents.hodB.get(URL)).body.data).toEqual([]);
    expect((await w.agents.sectionRep.get(URL)).status).toBe(403);
    expect((await write(w.agents.stores, 'post', `${URL}/issue`).send({ employeeId: w.employees.empA1.id, items: [] })).status).toBe(403);
  });
});
