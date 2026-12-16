import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { models, sequelize } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/anomalies';
const DAY = 86_400_000;
const batch = `AN-${randomUUID().slice(0, 8)}`;
let selfIssueId: string;

const issue = (employeeId: string, extra: object = {}) =>
  models.Allocation.create({
    employeeId,
    ppeItemId: w.ppe.gloves.id,
    stockId: w.stock.gloves.id,
    quantity: 1,
    issueDate: new Date(Date.now() - 30 * DAY),
    replacementFrequency: 12,
    allocationType: 'replacement',
    status: 'active',
    ...extra,
  });

const flagsFor = async (rule: string, key: string) =>
  sequelize.query<{ id: string; status: string }>(`SELECT id, status FROM anomaly_flags WHERE fingerprint = :f`, {
    replacements: { f: `${rule}:${key}` },
    type: 'SELECT' as never,
  });

beforeAll(async () => {
  await prepareV2();
  // The switch is read once and cached for 30 seconds, which covers this file
  await models.Setting.upsert({ category: 'features', key: 'anomalyReview', value: 'true', valueType: 'boolean' });
  w = await createRequestWorld();
  await models.Stock.update({ batchNumber: batch }, { where: { id: w.stock.gloves.id } });
  // Three people, one batch, each failing a month into a year's life
  for (const employee of [w.employees.empA1, w.employees.empA1b, w.employees.empA2]) {
    const allocation = await issue(employee.id as string);
    const res = await write(w.agents.admin, 'post', '/api/v2/failures').send({
      employeeId: employee.id,
      ppeItemId: w.ppe.gloves.id,
      allocationId: allocation.id,
      description: 'Seams split on the palm',
      failureType: 'defect',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }
  // A Stores user who is also an employee, issuing to themselves outside any request
  await models.User.update({ employeeId: w.employees.empB.id }, { where: { id: w.users.stores.id } });
  selfIssueId = (await issue(w.employees.empB.id as string, { issuedById: w.users.stores.id, issueDate: new Date() })).id as string;
});

afterAll(async () => {
  await models.User.update({ employeeId: null }, { where: { id: w.users.stores.id } });
  await models.Stock.update({ quarantined: false, quarantineReason: null }, { where: { id: w.stock.gloves.id } });
  await sequelize.query(`DELETE FROM anomaly_flags WHERE fingerprint IN (:f)`, {
    replacements: { f: [`premature-batch:${w.ppe.gloves.id}:${batch}`, `self-issue:${selfIssueId}`] },
  });
  await w.cleanup();
});

describe('anomaly review', () => {
  let flagId: string;

  it('is for SHEQ only', async () => {
    expect((await w.agents.hod.get(URL)).status).toBe(403);
    expect((await w.agents.stores.get(URL)).status).toBe(403);
  });

  it('flags a batch failing early across people, once however often the rules run', async () => {
    const run = await write(w.agents.sheq, 'post', `${URL}/run`).send({});
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.data.every((r: { error?: string }) => !r.error)).toBe(true);
    await write(w.agents.sheq, 'post', `${URL}/run`).send({});

    const [flag, ...extra] = await flagsFor('premature-batch', `${w.ppe.gloves.id}:${batch}`);
    expect(extra).toHaveLength(0);
    flagId = flag.id;
    const res = await w.agents.sheq.get(`${URL}/${flagId}`);
    expect(res.body.data).toMatchObject({
      rule: 'premature-batch',
      status: 'open',
      suggestedCause: 'batch-quality',
      batchNumber: batch,
      ppeItem: { id: w.ppe.gloves.id },
      evidence: { failures: 3, people: 3 },
    });

    const list = await w.agents.sheq.get(URL).query({ rule: 'premature-batch', status: 'open', pageSize: 100 });
    expect(list.body.data.map((f: { id: string }) => f.id)).toContain(flagId);
    expect(list.body.meta.summary.rules.find((r: { id: string }) => r.id === 'premature-batch').open).toBeGreaterThanOrEqual(1);
  });

  it('flags PPE issued to oneself', async () => {
    const [flag] = await flagsFor('self-issue', selfIssueId);
    expect(flag).toMatchObject({ status: 'open' });
  });

  it('records the decision, quarantining the batch, and can reopen it', async () => {
    const decided = await write(w.agents.sheq, 'post', `${URL}/${flagId}/decide`).send({ decision: 'quarantine-batch', note: 'Seams failing across sections' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body.data).toMatchObject({ status: 'actioned', decision: 'quarantine-batch', quarantinedLines: 1 });
    expect((await models.Stock.findByPk(w.stock.gloves.id))?.quarantined).toBe(true);

    expect((await write(w.agents.sheq, 'post', `${URL}/${flagId}/decide`).send({ decision: 'no-action', note: 'Second look' })).status).toBe(409);
    expect((await write(w.agents.sheq, 'post', `${URL}/${flagId}/reopen`).send({})).body.data.status).toBe('open');
    const dismissed = await write(w.agents.sheq, 'post', `${URL}/${flagId}/decide`).send({ decision: 'no-action', note: 'Known supplier issue, already claimed' });
    expect(dismissed.body.data.status).toBe('dismissed');

    // A later run refreshes the evidence but keeps the decision
    await write(w.agents.sheq, 'post', `${URL}/run`).send({});
    expect((await flagsFor('premature-batch', `${w.ppe.gloves.id}:${batch}`))[0].status).toBe('dismissed');
  });

  it('refuses to quarantine when the flag is not about a batch', async () => {
    const [flag] = await flagsFor('self-issue', selfIssueId);
    const res = await write(w.agents.sheq, 'post', `${URL}/${flag.id}/decide`).send({ decision: 'quarantine-batch', note: 'Wrong decision' });
    expect(res.status).toBe(409);
  });
});
