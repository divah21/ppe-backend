import { QueryTypes } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
const URL = '/api/v2/employees';
let w: Awaited<ReturnType<typeof world>>;

const world = async () => {
  const a = await fx.org();
  const b = await fx.org();
  const sibling = await fx.make('Section', { name: `${fx.tag}-sibling`, departmentId: a.department.id });
  const shaftFitter = await fx.make('JobTitle', { name: `${fx.tag}-Shaft fitter`, sectionId: b.section.id });
  const wrongTitle = await fx.make('JobTitle', { name: `${fx.tag}-Clerk`, sectionId: a.section.id });
  const mover = await fx.employee(a.section.id);
  const declined = await fx.employee(a.section.id);
  const byAdmin = await fx.employee(a.section.id);
  const leaver = await fx.employee(a.section.id);
  const retired = await fx.make('Section', { name: `${fx.tag}-retired`, departmentId: b.department.id, isActive: false });

  const users = {
    sectionRep: await fx.user('section-rep', { sectionId: a.section.id, departmentId: a.department.id }),
    hodA: await fx.user('hod', { departmentId: a.department.id }),
    hodB: await fx.user('hod', { departmentId: b.department.id }),
    deptRepB: await fx.user('department-rep', { departmentId: b.department.id }),
    admin: await fx.user('admin'),
  };
  const agents = {
    sectionRep: await signIn(users.sectionRep.username),
    hodA: await signIn(users.hodA.username),
    hodB: await signIn(users.hodB.username),
    deptRepB: await signIn(users.deptRepB.username),
    admin: await signIn(users.admin.username),
  };
  return { a, b, sibling, shaftFitter, wrongTitle, mover, declined, byAdmin, leaver, retired, users, agents };
};

/** Notices are written just after the response, so wait for them to land */
const noticesFor = (userId: string, type: string) =>
  vi.waitFor(
    async () => {
      const rows = await sequelize.query<{ title: string; link: string }>(`SELECT title, link FROM notifications WHERE user_id = :userId AND type = :type`, {
        replacements: { userId, type },
        type: QueryTypes.SELECT,
      });
      if (!rows.length) throw new Error(`no ${type} notice yet`);
      return rows;
    },
    { timeout: 3000, interval: 100 }
  );

beforeAll(async () => {
  await prepareV2();
  await models.Setting.upsert({ category: 'features', key: 'inAppNotifications', value: 'true', valueType: 'boolean' });
  w = await world();
}, 60_000);

afterAll(async () => {
  const ids = Object.values(w.users).map((u) => u.id as string);
  await sequelize.query(`DELETE FROM notifications WHERE user_id IN (:ids)`, { replacements: { ids } });
  await sequelize.query(`DELETE FROM employee_transfers WHERE employee_id IN (:ids)`, {
    replacements: { ids: [w.mover.id, w.declined.id, w.byAdmin.id, w.leaver.id] },
  });
  await fx.cleanup();
});

describe('moves into another department', () => {
  let moveId: string;

  it('lets the section rep ask, and tells the receiving HOD', async () => {
    const res = await write(w.agents.sectionRep, 'post', `${URL}/${w.mover.id}/moves`).send({
      sectionId: w.b.section.id,
      jobTitleId: w.shaftFitter.id,
      note: 'Needed on the shaft',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'pending', to: { section: w.b.section.name, jobTitle: w.shaftFitter.name }, canCancel: true, canDecide: false });
    moveId = res.body.data.id;

    const [notice] = await noticesFor(w.users.hodB.id, 'employee.move-requested');
    expect(notice).toMatchObject({ link: '/v2/employees/moves' });
    expect(notice!.title).toContain(w.mover.lastName);
    // Nothing moves until it is accepted
    expect((await models.Employee.findByPk(w.mover.id))!.sectionId).toBe(w.a.section.id);
  });

  it('allows one pending move per employee, and refuses moves that need no acceptance', async () => {
    const again = await write(w.agents.sectionRep, 'post', `${URL}/${w.mover.id}/moves`).send({ sectionId: w.b.section.id });
    expect(again.status).toBe(409);
    const inside = await write(w.agents.sectionRep, 'post', `${URL}/${w.declined.id}/moves`).send({ sectionId: w.sibling.id });
    expect(inside.status).toBe(422);
    const wrongTitle = await write(w.agents.sectionRep, 'post', `${URL}/${w.declined.id}/moves`).send({ sectionId: w.b.section.id, jobTitleId: w.wrongTitle.id });
    expect(wrongTitle.status).toBe(422);
    const admin = await write(w.agents.admin, 'post', `${URL}/${w.declined.id}/moves`).send({ sectionId: w.b.section.id });
    expect(admin.status).toBe(403);
  });

  it('shows each person the moves that concern them', async () => {
    const forB = await w.agents.hodB.get(`${URL}/moves`);
    expect(forB.body.data.find((m: { id: string }) => m.id === moveId)).toMatchObject({ canDecide: true });
    const forA = await w.agents.hodA.get(`${URL}/moves`);
    expect(forA.body.data.some((m: { id: string }) => m.id === moveId)).toBe(false);
    const asker = await w.agents.sectionRep.get(`${URL}/moves`);
    expect(asker.body.data.some((m: { id: string }) => m.id === moveId)).toBe(true);
    // Anyone who can see the employee sees a move waiting on them
    const onPage = await w.agents.hodA.get(`${URL}/moves`).query({ employeeId: w.mover.id });
    expect(onPage.body.data.map((m: { id: string }) => m.id)).toEqual([moveId]);
  });

  it('only lets the receiving HOD or an admin decide', async () => {
    expect((await write(w.agents.hodA, 'post', `${URL}/moves/${moveId}/accept`).send({})).status).toBe(403);
    expect((await write(w.agents.deptRepB, 'post', `${URL}/moves/${moveId}/accept`).send({})).status).toBe(403);
    expect((await write(w.agents.sectionRep, 'post', `${URL}/moves/${moveId}/decline`).send({})).status).toBe(403);
  });

  it('moves the employee when the receiving HOD accepts, and tells the asker', async () => {
    const res = await write(w.agents.hodB, 'post', `${URL}/moves/${moveId}/accept`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'accepted', canDecide: false });

    const moved = (await models.Employee.findByPk(w.mover.id))!;
    expect(moved).toMatchObject({ sectionId: w.b.section.id, jobTitleId: w.shaftFitter.id });
    const [transfer] = await sequelize.query<{ to_department_id: string }>(`SELECT to_department_id FROM employee_transfers WHERE employee_id = :id`, {
      replacements: { id: w.mover.id },
      type: QueryTypes.SELECT,
    });
    expect(transfer!.to_department_id).toBe(w.b.department.id);
    expect(await noticesFor(w.users.sectionRep.id, 'employee.move-accepted')).toHaveLength(1);
    expect((await write(w.agents.hodB, 'post', `${URL}/moves/${moveId}/decline`).send({})).status).toBe(409);
  });

  it('records a decline with its reason, and lets the asker withdraw', async () => {
    const asked = await write(w.agents.sectionRep, 'post', `${URL}/${w.declined.id}/moves`).send({ sectionId: w.b.section.id });
    const declined = await write(w.agents.hodB, 'post', `${URL}/moves/${asked.body.data.id}/decline`).send({ note: 'No vacancy' });
    expect(declined.body.data).toMatchObject({ status: 'declined', decisionNote: 'No vacancy' });
    const [notice] = await noticesFor(w.users.sectionRep.id, 'employee.move-declined');
    expect(notice!.title).toContain(w.declined.lastName);

    const again = await write(w.agents.sectionRep, 'post', `${URL}/${w.declined.id}/moves`).send({ sectionId: w.b.section.id });
    expect(again.status).toBe(201);
    expect((await write(w.agents.hodB, 'post', `${URL}/moves/${again.body.data.id}/cancel`).send({})).status).toBe(403);
    const cancelled = await write(w.agents.sectionRep, 'post', `${URL}/moves/${again.body.data.id}/cancel`).send({});
    expect(cancelled.body.data.status).toBe('cancelled');
    expect((await models.Employee.findByPk(w.declined.id))!.sectionId).toBe(w.a.section.id);
  });

  it('lets an admin accept too', async () => {
    const asked = await write(w.agents.sectionRep, 'post', `${URL}/${w.byAdmin.id}/moves`).send({ sectionId: w.b.section.id });
    const res = await write(w.agents.admin, 'post', `${URL}/moves/${asked.body.data.id}/accept`).send({ jobTitleId: w.shaftFitter.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await models.Employee.findByPk(w.byAdmin.id))!.sectionId).toBe(w.b.section.id);
  });

  it('offers sections in other departments to choose from', async () => {
    const res = await w.agents.sectionRep.get(`${URL}/move-targets`);
    const ids = res.body.data.map((s: { id: string }) => s.id);
    expect(ids).toContain(w.b.section.id);
    expect(ids).not.toContain(w.sibling.id);
    expect(ids).not.toContain(w.retired.id);
    expect((await write(w.agents.sectionRep, 'post', `${URL}/${w.leaver.id}/moves`).send({ sectionId: w.retired.id })).status).toBe(422);
    expect(res.body.data.find((t: { id: string }) => t.id === w.b.section.id).jobTitles).toEqual([{ id: w.shaftFitter.id, name: w.shaftFitter.name }]);
  });

  it('withdraws a waiting move when the employee leaves', async () => {
    const asked = await write(w.agents.sectionRep, 'post', `${URL}/${w.leaver.id}/moves`).send({ sectionId: w.b.section.id });
    expect(asked.status).toBe(201);
    const exit = await write(w.agents.admin, 'post', `${URL}/${w.leaver.id}/exit`).send({ date: '2026-12-01', reason: 'resigned' });
    expect(exit.status, JSON.stringify(exit.body)).toBe(200);
    const [move] = await sequelize.query<{ status: string }>(`SELECT status FROM move_requests WHERE id = :id`, {
      replacements: { id: asked.body.data.id },
      type: QueryTypes.SELECT,
    });
    expect(move!.status).toBe('cancelled');
    expect((await write(w.agents.hodB, 'post', `${URL}/moves/${asked.body.data.id}/accept`).send({})).status).toBe(409);
  });
});
