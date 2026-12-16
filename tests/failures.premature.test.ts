import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { models, sequelize } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/failures';
const DAY = 86_400_000;
const jobTitleId = randomUUID();

const issue = (employeeId: string, daysAgo: number, months: number) =>
  models.Allocation.create({
    employeeId,
    ppeItemId: w.ppe.gloves.id,
    stockId: w.stock.gloves.id,
    quantity: 1,
    issueDate: new Date(Date.now() - daysAgo * DAY),
    replacementFrequency: months,
    allocationType: 'replacement',
    status: 'active',
  });

const report = async (allocationId: string, employeeId: string, extra: object = {}) => {
  const res = await write(w.agents.sectionRep, 'post', URL).send({
    employeeId,
    ppeItemId: w.ppe.gloves.id,
    allocationId,
    description: 'Seams split on the palm',
    failureType: 'defect',
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data;
};

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
  await models.Stock.update({ batchNumber: 'B-77', supplier: `${w.fx.tag} Batch Supplies` }, { where: { id: w.stock.gloves.id } });
  // Heavy-use job title: gloves are expected to last 3 months instead of 12
  await sequelize.query(`INSERT INTO job_titles (id, name, "sectionId", heavy_use, "isActive", "createdAt", "updatedAt") VALUES (:id, :name, :section, TRUE, TRUE, NOW(), NOW())`, {
    replacements: { id: jobTitleId, name: `Heavy ${jobTitleId.slice(0, 6)}`, section: w.employees.empA1b.sectionId },
  });
  await models.Employee.update({ jobTitleId }, { where: { id: w.employees.empA1b.id } });
  await models.PPEItem.update({ heavyUseFrequency: 3, supplier: `${w.fx.tag} Safety Supplies` }, { where: { id: w.ppe.gloves.id } });
});
afterAll(async () => {
  await models.Stock.update({ quarantined: false }, { where: { id: w.stock.gloves.id } });
  await w.cleanup();
  await sequelize.query(`DELETE FROM job_titles WHERE id = :id`, { replacements: { id: jobTitleId } });
});

describe('premature failures', () => {
  let early: { id: string };
  let late: { id: string };

  it('records how much of its expected life the PPE used, and where it came from', async () => {
    early = await report((await issue(w.employees.empA1.id, 30, 6)).id as string, w.employees.empA1.id, { suspectedCause: 'manufacturing-defect' });
    expect(early).toMatchObject({ suspectedCause: 'manufacturing-defect', life: { premature: true, batchNumber: 'B-77' } });
    expect((early as unknown as { life: { usedPct: number } }).life.usedPct).toBeCloseTo(16.4, 0);

    // 120 days against a 3-month heavy-use life is past its expected life, though the issue said 12 months
    late = await report((await issue(w.employees.empA1b.id, 120, 12)).id as string, w.employees.empA1b.id);
    expect(late).toMatchObject({ life: { premature: false } });
    expect((late as unknown as { life: { usedPct: number } }).life.usedPct).toBeGreaterThan(100);
  });

  it('groups premature failures and lists them', async () => {
    const byBatch = await w.agents.sheq.get(`${URL}/premature`).query({ groupBy: 'batch', departmentId: w.a.department.id });
    expect(byBatch.status, JSON.stringify(byBatch.body)).toBe(200);
    const batch = byBatch.body.data.groups.find((g: { key: string }) => g.key === `${w.ppe.gloves.id}:B-77`);
    expect(batch).toMatchObject({ failures: 2, measured: 2, premature: 1, prematureRate: 50, people: 2 });

    const bySupplier = await w.agents.sheq.get(`${URL}/premature`).query({ groupBy: 'supplier', departmentId: w.a.department.id });
    // The supplier of the stock line issued, ahead of the catalogue's
    const labels = bySupplier.body.data.groups.map((g: { label: string }) => g.label);
    expect(bySupplier.body.data.groups.find((g: { label: string }) => g.label === `${w.fx.tag} Batch Supplies`)).toMatchObject({ failures: 2, premature: 1 });
    expect(labels).not.toContain(`${w.fx.tag} Safety Supplies`);

    const byEmployee = await w.agents.hodB.get(`${URL}/premature`).query({ groupBy: 'employee' });
    expect(byEmployee.body.data.groups.some((g: { key: string }) => g.key === w.employees.empA1.id)).toBe(false);

    const list = await w.agents.sheq.get(URL).query({ premature: 'true', employeeId: w.employees.empA1.id });
    expect(list.body.data.map((f: { id: string }) => f.id)).toEqual([early.id]);
  });

  it('keeps the cause SHEQ confirms', async () => {
    const res = await write(w.agents.sheq, 'post', `${URL}/${early.id}/review`).send({
      decision: 'approve',
      comment: 'Batch defect confirmed on inspection',
      confirmedCause: 'manufacturing-defect',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.confirmedCause).toBe('manufacturing-defect');
  });

  it('stops every issue from a quarantined batch until it is released', async () => {
    const stockUrl = `/api/v2/stock/${w.stock.gloves.id}`;
    expect((await write(w.agents.hod, 'post', `${stockUrl}/quarantine`).send({ reason: 'Seam failures' })).status).toBe(403);
    const q = await write(w.agents.sheq, 'post', `${stockUrl}/quarantine`).send({ reason: 'Seam failures under investigation' });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect((await w.agents.stores.get(stockUrl)).body.data).toMatchObject({ quarantined: true, quarantineReason: 'Seam failures under investigation' });

    const options = await w.agents.stores.get(`${URL}/${early.id}/stock-options`);
    expect(options.body.data.map((o: { id: string }) => o.id)).not.toContain(w.stock.gloves.id);
    const replace = await write(w.agents.stores, 'post', `${URL}/${early.id}/replace`).send({ stockId: w.stock.gloves.id, quantity: 1 });
    expect(replace.status).toBe(409);
    expect(replace.body.error.message).toMatch(/quarantined/);
    // Stores can still write the bad stock off
    const writeOff = await write(w.agents.stores, 'post', `${stockUrl}/adjust`).send({ delta: -2, reasonCode: 'damage', reason: 'Seams split' });
    expect(writeOff.status, JSON.stringify(writeOff.body)).toBe(200);

    expect((await write(w.agents.stores, 'post', `${stockUrl}/release`).send({})).status).toBe(200);
    const after = await w.agents.stores.get(`${URL}/${early.id}/stock-options`);
    expect(after.body.data.map((o: { id: string }) => o.id)).toContain(w.stock.gloves.id);
  });
});
