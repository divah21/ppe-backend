import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/requests';

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
});
afterAll(() => w.cleanup());

const approved = async (items: Array<{ ppeItemId: string; quantity: number; size?: string }>) => {
  const r = await w.insertRequest('approved', w.employees.empA2, items, { storesApprovalDate: new Date() });
  const rows = await models.RequestItem.findAll({ where: { requestId: r.id }, order: [['createdAt', 'ASC']] });
  const line = (ppeItemId: string) => rows.find((i) => i.ppeItemId === ppeItemId)!.id as string;
  return { id: r.id as string, line };
};

const queueRow = async (id: string, query: Record<string, string> = {}) => {
  const res = await w.agents.stores.get(`${URL}/fulfilment-queue`).query({ q: w.employees.empA2.worksNumber, pageSize: 100, ...query });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { row: res.body.data.find((r: { id: string }) => r.id === id), meta: res.body.meta };
};

describe('item alternatives', () => {
  it('lets Stores or SHEQ list what may stand in for an item', async () => {
    const path = `/api/v2/ppe-items/${w.ppe.helmet.id}/alternatives`;
    expect((await write(w.agents.hod, 'put', path).send({ items: [{ ppeItemId: w.ppe.gloves.id }] })).status).toBe(403);
    expect((await write(w.agents.sheq, 'put', path).send({ items: [{ ppeItemId: w.ppe.helmet.id }] })).status).toBe(422);
    const res = await write(w.agents.sheq, 'put', path).send({ items: [{ ppeItemId: w.ppe.gloves.id, note: 'Site visits only' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual([expect.objectContaining({ ppeItemId: w.ppe.gloves.id, note: 'Site visits only', inStock: expect.any(Number) })]);
    expect((await w.agents.stores.get(path)).body.data).toHaveLength(1);
  });
});

describe('availability when issuing', () => {
  it('says per line whether the exact size, another size or only an alternative is in stock', async () => {
    const r = await approved([
      { ppeItemId: w.ppe.gloves.id, quantity: 1 },
      { ppeItemId: w.ppe.boots.id, quantity: 3, size: '9' },
      { ppeItemId: w.ppe.helmet.id, quantity: 1 },
    ]);
    const res = await w.agents.stores.get(`${URL}/${r.id}/stock-options`);
    expect(res.status).toBe(200);
    const by = (id: string) => res.body.data.find((l: { requestItemId: string }) => l.requestItemId === id);
    expect(by(r.line(w.ppe.gloves.id)).availability).toBe('exact');
    expect(by(r.line(w.ppe.boots.id)).availability).toBe('other-size');
    const helmet = by(r.line(w.ppe.helmet.id));
    expect(helmet.availability).toBe('alternative');
    expect(helmet.alternatives[0]).toMatchObject({ ppeItemId: w.ppe.gloves.id, stock: [expect.objectContaining({ stockId: w.stock.gloves.id })] });

    const { row } = await queueRow(r.id);
    expect(row).toMatchObject({ availability: 'partial', openLines: 3, readyLines: 1 });
  });
});

describe('structured substitution', () => {
  it('records what was asked for beside what was issued, and why', async () => {
    const r = await approved([
      { ppeItemId: w.ppe.boots.id, quantity: 1, size: '9' },
      { ppeItemId: w.ppe.helmet.id, quantity: 1 },
    ]);
    const res = await write(w.agents.stores, 'post', `${URL}/${r.id}/fulfil`).send({
      items: [
        { requestItemId: r.line(w.ppe.boots.id), stockId: w.stock.boots8.id, quantity: 1 },
        { requestItemId: r.line(w.ppe.helmet.id), stockId: w.stock.gloves.id, quantity: 1, substitutionReason: 'employee-preference' },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const allocations = await models.Allocation.findAll({ where: { requestId: r.id } });
    const boots = allocations.find((a) => a.ppeItemId === w.ppe.boots.id)!;
    const swapped = allocations.find((a) => a.ppeItemId === w.ppe.gloves.id)!;
    expect(boots).toMatchObject({ size: '8', requestedSize: '9', requestedPpeItemId: w.ppe.boots.id, substitutionReason: 'size-unavailable' });
    expect(swapped).toMatchObject({ requestedPpeItemId: w.ppe.helmet.id, substitutionReason: 'employee-preference' });

    const summary = await w.agents.sheq.get('/api/v2/stock/substitutions');
    expect(summary.status).toBe(200);
    expect(summary.body.data).toContainEqual(
      expect.objectContaining({
        requested: { ppeItemId: w.ppe.boots.id, name: w.ppe.boots.name, size: '9' },
        issued: { ppeItemId: w.ppe.boots.id, name: w.ppe.boots.name, size: '8' },
        reason: 'size-unavailable',
      })
    );
  });
});

describe('back-orders and the queue', () => {
  it('marks owed lines as waiting for stock, and clears the mark once issued in full', async () => {
    const r = await approved([
      { ppeItemId: w.ppe.gloves.id, quantity: 2 },
      { ppeItemId: w.ppe.helmet.id, quantity: 1 },
    ]);
    const helmet = r.line(w.ppe.helmet.id);
    const path = `${URL}/${r.id}/back-order`;
    expect((await write(w.agents.hod, 'post', path).send({ items: [{ requestItemId: helmet, backOrdered: true }] })).status).toBe(403);
    const res = await write(w.agents.stores, 'post', path).send({ items: [{ requestItemId: helmet, backOrdered: true, note: 'Supplier delivery next week' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await models.RequestItem.findByPk(helmet))!.backOrderNote).toBe('Supplier delivery next week');

    const { row, meta } = await queueRow(r.id, { availability: 'back-ordered' });
    expect(row).toMatchObject({ availability: 'back-ordered' });
    expect(meta.counts['back-ordered']).toBeGreaterThanOrEqual(1);
    expect((await w.agents.hod.get(`${URL}/fulfilment-queue`)).status).toBe(403);

    const gloves = r.line(w.ppe.gloves.id);
    await write(w.agents.stores, 'post', `${URL}/${r.id}/fulfil`).send({ items: [{ requestItemId: gloves, stockId: w.stock.gloves.id, quantity: 2 }] });
    expect((await write(w.agents.stores, 'post', path).send({ items: [{ requestItemId: gloves, backOrdered: true }] })).status).toBe(422);

    await write(w.agents.stores, 'post', path).send({ items: [{ requestItemId: gloves, backOrdered: false }] });
    const issued = await write(w.agents.stores, 'post', `${URL}/${r.id}/fulfil`).send({
      items: [{ requestItemId: helmet, stockId: w.stock.gloves.id, quantity: 1, substitutionReason: 'item-unavailable' }],
    });
    expect(issued.status).toBe(200);
    expect((await models.RequestItem.findByPk(helmet))!.backOrdered).toBe(false);
    expect((await queueRow(r.id)).row).toBeUndefined();
  });

  it('lists a fully covered request as ready', async () => {
    const r = await approved([{ ppeItemId: w.ppe.gloves.id, quantity: 1 }]);
    expect((await queueRow(r.id, { availability: 'ready' })).row).toMatchObject({ availability: 'ready', openLines: 1, readyLines: 1 });
    expect((await queueRow(r.id, { availability: 'short' })).row).toBeUndefined();
  });

  it('counts unsized stock for a sized request, and does not count the same stock twice', async () => {
    const sized = await approved([{ ppeItemId: w.ppe.gloves.id, quantity: 1, size: 'L' }]);
    expect((await queueRow(sized.id)).row).toMatchObject({ availability: 'ready' });
    const twice = await approved([
      { ppeItemId: w.ppe.gloves.id, quantity: 60 },
      { ppeItemId: w.ppe.gloves.id, quantity: 60 },
    ]);
    expect((await queueRow(twice.id)).row).toMatchObject({ availability: 'short', openLines: 2, readyLines: 0 });
  });
});

describe('issue notes', () => {
  it('keeps the Stores approval comment and shows each issue note on the issue step', async () => {
    const r = await w.insertRequest('approved', w.employees.empA2, [{ ppeItemId: w.ppe.gloves.id, quantity: 2 }], {
      storesApprovalDate: new Date(),
      storesComment: 'Approved for the night shift',
    });
    const line = (await models.RequestItem.findOne({ where: { requestId: r.id } }))!.id as string;
    const issue = (note: string) =>
      write(w.agents.stores, 'post', `${URL}/${r.id}/fulfil`).send({ items: [{ requestItemId: line, stockId: w.stock.gloves.id, quantity: 1 }], note });
    expect((await issue('First pair collected by the supervisor')).status).toBe(200);
    expect((await issue('Second pair collected in person')).status).toBe(200);

    const timeline = (await w.agents.stores.get(`${URL}/${r.id}`)).body.data.timeline as Array<{ key: string; comment: string | null }>;
    expect(timeline.find((s) => s.key === 'stores')?.comment).toBe('Approved for the night shift');
    expect(timeline.find((s) => s.key === 'issue')?.comment).toBe('First pair collected by the supervisor\nSecond pair collected in person');
  });
});
