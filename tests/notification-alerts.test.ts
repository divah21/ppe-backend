import { QueryTypes } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { warnNearBudget } from '../src/modules/ai/usage';
import { noticeFailureReported, noticeFailureReviewed } from '../src/modules/failures/notify';
import { budgetAlert, lowStockAlert, renewalsAlert } from '../src/modules/notifications/alerts';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
let w: Awaited<ReturnType<typeof world>>;

const world = async () => {
  const org = await fx.org();
  const boots = await fx.make('PPEItem', { itemCode: `${fx.tag}-BOOT`, name: `${fx.tag} Boots`, category: 'FEET', replacementFrequency: 12 });
  const emp = await fx.employee(org.section.id);
  const leaver = await fx.employee(org.section.id);
  const importLeaver = await fx.employee(org.section.id);
  await fx.make('Allocation', { employeeId: importLeaver.id, ppeItemId: boots.id, quantity: 1, status: 'active', issueDate: new Date() });
  // Issued 11.5 months ago, so due within the 30-day warning window
  await fx.make('Allocation', { employeeId: emp.id, ppeItemId: boots.id, quantity: 1, status: 'active', issueDate: new Date(Date.now() - 350 * 86_400_000) });
  await fx.make('Allocation', { employeeId: leaver.id, ppeItemId: boots.id, quantity: 1, status: 'active', issueDate: new Date() });
  await fx.make('Stock', { ppeItemId: boots.id, quantity: 0, minLevel: 5, size: null });
  // 95 of a 100 budget spent this year
  await fx.make('Allocation', {
    employeeId: emp.id,
    ppeItemId: boots.id,
    quantity: 1,
    status: 'returned',
    issueDate: new Date(),
    totalCost: 95,
    sectionId: org.section.id,
    departmentId: org.department.id,
  });
  await fx.make('Budget', { departmentId: org.department.id, fiscalYear: new Date().getFullYear(), allocatedAmount: 100, period: 'annual', status: 'active' });
  const report = await fx.make('FailureReport', {
    employeeId: emp.id,
    ppeItemId: boots.id,
    description: `${fx.tag} sole split`,
    failureType: 'damage',
    severity: 'medium',
    status: 'pending-sheq-review',
    reportedDate: new Date(),
  });
  const users = {
    sheq: await fx.user('sheq'),
    stores: await fx.user('stores'),
    sectionRep: await fx.user('section-rep', { sectionId: org.section.id }),
    hod: await fx.user('hod', { departmentId: org.department.id }),
    admin: await fx.user('admin'),
  };
  return { org, boots, emp, leaver, importLeaver, report, users, adminAgent: await signIn(users.admin.username) };
};

const noticesOf = (userId: string, type: string) =>
  sequelize.query<{ title: string; link: string }>(`SELECT title, link FROM notifications WHERE user_id = :userId AND type = :type`, {
    replacements: { userId, type },
    type: QueryTypes.SELECT,
  });

const eventually = (userId: string, type: string, n = 1) => expect.poll(async () => (await noticesOf(userId, type)).length).toBe(n);

beforeAll(async () => {
  await prepareV2();
  await models.Setting.upsert({ category: 'features', key: 'inAppNotifications', value: 'true', valueType: 'boolean' });
  w = await world();
}, 60_000);

afterAll(async () => {
  await models.Setting.destroy({ where: { category: 'notifications', key: ['budgetAlerts', 'budgetThreshold'] } });
  await sequelize.query(`DELETE FROM notifications WHERE user_id IN (:ids)`, { replacements: { ids: Object.values(w.users).map((u) => u.id) } });
  await fx.cleanup();
});

describe('failure notices', () => {
  it('tells SHEQ about a new report, then Stores and the section rep about the approval', async () => {
    noticeFailureReported(w.report.id, w.users.admin.id);
    await eventually(w.users.sheq.id, 'failure.reported');
    noticeFailureReviewed(w.report.id, w.users.sheq.id, true, 'Worn out early');
    await eventually(w.users.stores.id, 'failure.approved');
    await eventually(w.users.sectionRep.id, 'failure.approved');
    expect((await noticesOf(w.users.sectionRep.id, 'failure.approved'))[0]!.link).toBe(`/v2/failures/${w.report.id}`);
  });
});

describe('exit with PPE not returned', () => {
  it('tells Stores and SHEQ', async () => {
    const res = await write(w.adminAgent, 'post', `/api/v2/employees/${w.leaver.id}/exit`).send({ date: new Date().toISOString().slice(0, 10), reason: 'resigned' });
    expect(res.status).toBe(200);
    await eventually(w.users.stores.id, 'employee.exited');
    await eventually(w.users.sheq.id, 'employee.exited');
  });

  it('sends one notice for leavers marked in the HR import', async () => {
    const e = w.importLeaver;
    const res = await write(w.adminAgent, 'post', '/api/v2/employees/import').send({
      dryRun: false,
      rows: [{ worksNumber: e.worksNumber, firstName: e.firstName, lastName: e.lastName, section: w.org.section.name, contractType: 'TERMINATED' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await eventually(w.users.stores.id, 'employee.exited', 2);
    expect((await noticesOf(w.users.stores.id, 'employee.exited')).map((n) => n.title)).toContain(
      'HR import: 1 leaver left with 1 PPE item not returned'
    );
  });

  it('sends each receiving department one notice for the people the HR import moved into it', async () => {
    const to = await fx.org();
    const receivingHod = await fx.user('hod', { departmentId: to.department.id });
    const movers = [await fx.employee(w.org.section.id), await fx.employee(w.org.section.id)];
    const res = await write(w.adminAgent, 'post', '/api/v2/employees/import').send({
      dryRun: false,
      rows: movers.map((e) => ({ worksNumber: e.worksNumber, firstName: e.firstName, lastName: e.lastName, section: to.section.name })),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    try {
      await eventually(receivingHod.id, 'employee.transferred');
      const [notice] = await sequelize.query<{ title: string; body: string }>(
        `SELECT title, body FROM notifications WHERE user_id = :id AND type = 'employee.transferred'`,
        { replacements: { id: receivingHod.id }, type: QueryTypes.SELECT }
      );
      expect(notice!.title).toBe(`HR import: 2 people moved into ${to.department.name}`);
      expect(notice!.body).toContain(movers[0]!.worksNumber as string);
      expect(await noticesOf(w.users.hod.id, 'employee.transferred')).toEqual([]);
    } finally {
      await sequelize.query(`DELETE FROM notifications WHERE user_id = :id`, { replacements: { id: receivingHod.id } });
    }
  });
});

describe('daily alerts', () => {
  it('sends the low-stock digest once a day', async () => {
    expect(await lowStockAlert()).toBeGreaterThan(0);
    await lowStockAlert();
    expect(await noticesOf(w.users.stores.id, 'stock.low')).toHaveLength(1);
  });

  it("sends each section rep their section's renewals once a day", async () => {
    await renewalsAlert();
    await renewalsAlert();
    const [notice, ...more] = await noticesOf(w.users.sectionRep.id, 'renewals.due');
    expect(more).toHaveLength(0);
    expect(notice!.title).toMatch(/^1 PPE item is due for renewal within \d+ days$/);
  });

  it('warns the HOD once a month when the department passes the budget threshold', async () => {
    await models.Setting.upsert({ category: 'notifications', key: 'budgetAlerts', value: 'false', valueType: 'boolean' });
    expect(await budgetAlert()).toBe(0);
    await models.Setting.upsert({ category: 'notifications', key: 'budgetAlerts', value: 'true', valueType: 'boolean' });
    await models.Setting.upsert({ category: 'notifications', key: 'budgetThreshold', value: '96', valueType: 'number' });
    await budgetAlert();
    expect(await noticesOf(w.users.hod.id, 'budget.threshold')).toHaveLength(0);
    await models.Setting.upsert({ category: 'notifications', key: 'budgetThreshold', value: '80', valueType: 'number' });
    await budgetAlert();
    await budgetAlert();
    const notices = await noticesOf(w.users.hod.id, 'budget.threshold');
    expect(notices).toEqual([{ title: `${w.org.department.name} has used 95% of its PPE budget`, link: '/v2/budgets' }]);
  });

  it('warns about the AI budget once a month', async () => {
    await warnNearBudget(w.users.admin.id, 4.1, 5);
    await warnNearBudget(w.users.admin.id, 4.6, 5);
    expect(await noticesOf(w.users.admin.id, 'ai.budget')).toEqual([{ title: "You have used 82% of this month's AI budget", link: '/v2/assistant' }]);
  });

});
