import { QueryTypes } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inTransaction, models, sequelize } from '../src/core/db';
import { deductStock, restoreStock } from '../src/modules/stock/ledger';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

type Agent = Awaited<ReturnType<typeof signIn>>;

const fx = createFixtures();
let stores: Agent;
let sheq: Agent;
let hod: Agent;
let storesUser: { id: string; username: string };
let gloves: { id: string };
let line: { id: string };

type Ledger = { type: string; quantity: number; balance: number | null; user_id: string | null; reason: string | null };
const ledger = (stockId: string) =>
  sequelize.query<Ledger>(`SELECT type, quantity, balance, user_id, reason FROM stock_movements WHERE stock_id = :stockId ORDER BY id`, {
    replacements: { stockId },
    type: QueryTypes.SELECT,
  });

beforeAll(async () => {
  await prepareV2();
  const { department } = await fx.org();
  gloves = await fx.make('PPEItem', { name: `${fx.tag} Gloves`, itemCode: `${fx.tag}-GL`, category: `${fx.tag}-HANDS` });
  storesUser = await fx.user('stores');
  stores = await signIn(storesUser.username);
  sheq = await signIn((await fx.user('sheq')).username);
  hod = await signIn((await fx.user('hod', { departmentId: department.id })).username);
  const created = await write(stores, 'post', '/api/v2/stock').send({ ppeItemId: gloves.id, quantity: 20, unitPriceUSD: 3 });
  line = created.body.data.stock;
  fx.track('Stock', line.id);
});
afterAll(() => fx.cleanup());

describe('stock movements ledger', () => {
  it('records a new line as a receipt by the signed-in user, in Main Stores', async () => {
    expect(await ledger(line.id)).toEqual([
      { type: 'RECEIPT', quantity: 20, balance: 20, user_id: storesUser.id, reason: 'New stock line' },
    ]);
    const [main] = await sequelize.query<{ main: boolean }>(
      `SELECT l.type = 'MAIN' AS main FROM stocks s JOIN stock_locations l ON l.id = s.location_id WHERE s.id = :id`,
      { replacements: { id: line.id }, type: QueryTypes.SELECT }
    );
    expect(main?.main).toBe(true);
  });

  it('labels adjustments and write-offs with their reason', async () => {
    await write(stores, 'post', `/api/v2/stock/${line.id}/adjust`).send({ delta: 4, reason: 'Found in bin', reasonCode: 'stocktake' });
    await write(stores, 'post', `/api/v2/stock/${line.id}/adjust`).send({ delta: -2, reason: 'Torn', reasonCode: 'damage' });
    expect((await ledger(line.id)).slice(1)).toMatchObject([
      { type: 'ADJUST', quantity: 4, balance: 24, reason: 'Found in bin' },
      { type: 'WRITE_OFF', quantity: -2, balance: 22, reason: 'Torn' },
    ]);
  });

  it('records changes made without a label, and a refused change leaves no label behind', async () => {
    await inTransaction(async (t) => {
      // Not enough stock: nothing changes, and its label must not stick to the next change
      expect(await deductStock(line.id, 500, { transaction: t, movement: { type: 'ISSUE', reason: 'Too many' } })).toBeNull();
      await models.Stock.update({ quantity: 25 }, { where: { id: line.id }, transaction: t });
    });
    await restoreStock(line.id, 1, { movement: { type: 'RETURN', reason: 'Unused' } });
    expect((await ledger(line.id)).slice(3)).toMatchObject([
      { type: 'ADJUST', quantity: 3, balance: 25, reason: null },
      { type: 'RETURN', quantity: 1, balance: 26, reason: 'Unused' },
    ]);
  });

  it('records who deleted every line in a bulk delete, like the v1 route', async () => {
    // Loaded the way the helper loads it, so both share one actor store
    const { withMovement } = require('../helpers/stock_helper');
    const { runAsActor } = require('../src/core/actor');
    const lines = await Promise.all([1, 2].map((n) => fx.make('Stock', { ppeItemId: gloves.id, quantity: n, location: `${fx.tag} bin ${n}` })));
    const ids = lines.map((l: { id: string }) => l.id);
    await new Promise<void>((done, fail) =>
      runAsActor(storesUser.id, () => {
        withMovement({ type: 'WRITE_OFF', reason: 'Stock line deleted' }, (transaction: unknown) =>
          models.Stock.destroy({ where: { id: ids }, transaction: transaction as never })
        ).then(() => done(), fail);
      })
    );
    for (const id of ids) {
      expect((await ledger(id)).at(-1)).toMatchObject({ type: 'WRITE_OFF', balance: 0, user_id: storesUser.id });
    }
  });

  it('keeps every line balance equal to its quantity', async () => {
    const [off] = await sequelize.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM stocks s
        WHERE s.quantity IS DISTINCT FROM (SELECT m.balance FROM stock_movements m
                                            WHERE m.stock_id = s.id AND m.balance IS NOT NULL ORDER BY m.id DESC LIMIT 1)`,
      { type: QueryTypes.SELECT }
    );
    expect(Number(off?.n)).toBe(0);
  });

  it("shows a line's history newest first", async () => {
    const res = await stores.get(`/api/v2/stock/${line.id}/movements`);
    expect(res.status).toBe(200);
    expect(res.body.data.map((m: { type: string }) => m.type)).toEqual(['RETURN', 'ADJUST', 'WRITE_OFF', 'ADJUST', 'RECEIPT']);
    expect(res.body.data[4]).toMatchObject({ change: 20, balance: 20, by: storesUser.username, item: { id: gloves.id } });
  });

  it('lists movements across the mine with filters, for Stores and SHEQ only', async () => {
    const res = await sheq.get('/api/v2/stock/movements').query({ ppeItemId: gloves.id, type: 'ADJUST' });
    expect(res.status).toBe(200);
    expect(res.body.meta.total).toBe(2);
    expect(res.body.data.every((m: { type: string }) => m.type === 'ADJUST')).toBe(true);
    expect((await hod.get('/api/v2/stock/movements')).status).toBe(403);
  });

  it('exports the filtered movements to Excel', async () => {
    const res = await stores.get('/api/v2/stock/movements').query({ ppeItemId: gloves.id, format: 'xlsx' }).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
  });

  it('lists the stock locations', async () => {
    const res = await stores.get('/api/v2/stock/locations');
    expect(res.body.data[0]).toMatchObject({ name: 'Main Stores', type: 'MAIN' });
  });
});
