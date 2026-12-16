import { QueryTypes } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models, sequelize, type Row } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
let w: Awaited<ReturnType<typeof world>>;

const world = async () => {
  const a = await fx.org();
  const b = await fx.org();
  const sibling = await fx.make('Section', { name: `${fx.tag}-sibling`, departmentId: a.department.id });
  const fitter = await fx.make('JobTitle', { name: `${fx.tag}-Fitter`, sectionId: a.section.id });
  const boots = await fx.make('PPEItem', { itemCode: `${fx.tag}-BOOT`, name: `${fx.tag} Boots`, category: 'FEET' });
  const helmet = await fx.make('PPEItem', { itemCode: `${fx.tag}-HELM`, name: `${fx.tag} Helmet`, category: 'HEAD' });
  const gloves = await fx.make('PPEItem', { itemCode: `${fx.tag}-GLOV`, name: `${fx.tag} Gloves`, category: 'HAND' });
  await fx.make('JobTitlePPEMatrix', { jobTitleId: fitter.id, ppeItemId: boots.id, quantityRequired: 1, isActive: true });
  await fx.make('JobTitlePPEMatrix', { jobTitleId: fitter.id, ppeItemId: gloves.id, quantityRequired: 1, isActive: true });

  const holder = await fx.employee(a.section.id, { jobTitleId: fitter.id });
  const other = await fx.employee(a.section.id, { jobTitleId: fitter.id });
  const neighbour = await fx.employee(sibling.id);
  const bootsHeld = await fx.make('Allocation', { employeeId: holder.id, ppeItemId: boots.id, quantity: 1, issueDate: new Date() });

  const admin = await signIn((await fx.user('admin')).username);
  const sheq = await signIn((await fx.user('sheq')).username);
  const sectionRep = await signIn((await fx.user('section-rep', { sectionId: a.section.id })).username);
  const hodB = await fx.user('hod', { departmentId: b.department.id });
  return { a, b, sibling, fitter, boots, helmet, gloves, holder, other, neighbour, bootsHeld, admin, sheq, sectionRep, hodB };
};

// Swap boots for a helmet on the Fitter job title
const change = (retire?: boolean) => ({
  upserts: [{ jobTitleId: w.fitter.id, ppeItemId: w.helmet.id, quantityRequired: 1 }],
  deletes: [{ jobTitleId: w.fitter.id, ppeItemId: w.boots.id }],
  retire,
});

beforeAll(async () => {
  await prepareV2();
  await models.Setting.upsert({ category: 'features', key: 'inAppNotifications', value: 'true', valueType: 'boolean' });
  w = await world();
}, 60_000);

afterAll(async () => {
  await sequelize.query(`DELETE FROM notifications WHERE user_id = :id`, { replacements: { id: w.hodB.id } });
  await models.JobTitlePPEMatrix.destroy({ where: { jobTitleId: w.fitter.id } });
  await fx.cleanup();
});

describe('matrix edits show and apply who they affect', () => {
  it('previews the change without saving it', async () => {
    const res = await write(w.sheq, 'post', '/api/v2/matrix/job-titles/impact').send(change());
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      employees: 2,
      added: [{ id: w.helmet.id, name: w.helmet.name, employees: 2 }],
      notRequired: [{ id: w.boots.id, name: w.boots.name, employees: 1 }],
    });
    expect(await models.JobTitlePPEMatrix.count({ where: { jobTitleId: w.fitter.id, ppeItemId: w.helmet.id } })).toBe(0);
  });

  it('only matrix editors can preview', async () => {
    expect((await write(w.sectionRep, 'post', '/api/v2/matrix/job-titles/impact').send(change())).status).toBe(403);
  });

  it('marks held items no longer required when asked', async () => {
    const res = await write(w.sheq, 'put', '/api/v2/matrix/job-titles/entries').send(change(true));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ created: 1, updated: 0, deleted: 1, retired: 1 });
    expect((await models.Allocation.findByPk(w.bootsHeld.id))!.status).toBe('not-required');
  });
});

describe('moving into another department', () => {
  it("tells the receiving department's HOD", async () => {
    const res = await write(w.admin, 'put', `/api/v2/employees/${w.other.id}`).send({
      worksNumber: w.other.worksNumber,
      firstName: w.other.firstName,
      lastName: w.other.lastName,
      sectionId: w.b.section.id,
      jobTitleId: null,
    });
    expect(res.status).toBe(200);
    await expect
      .poll(async () =>
        (await sequelize.query(`SELECT type, link FROM notifications WHERE user_id = :id`, { replacements: { id: w.hodB.id }, type: QueryTypes.SELECT })) as Row[]
      )
      .toEqual([{ type: 'employee.transferred', link: `/v2/employees/${w.other.id}` }]);
  });
});

describe('section reps read their whole department', () => {
  it('lists and opens employees in other sections of the department, read-only', async () => {
    const list = await w.sectionRep.get('/api/v2/employees').query({ q: w.neighbour.worksNumber });
    expect(list.body.data.map((e: Row) => e.id)).toEqual([w.neighbour.id]);

    const one = await w.sectionRep.get(`/api/v2/employees/${w.neighbour.id}`);
    expect(one.status).toBe(200);
    expect(one.body.data.allowedActions).toEqual([]);
    expect((await w.sectionRep.get(`/api/v2/employees/${w.neighbour.id}/transcript`)).status).toBe(200);
  });

  it('still acts only on their own section', async () => {
    const res = await write(w.sectionRep, 'put', `/api/v2/employees/${w.neighbour.id}`).send({
      worksNumber: w.neighbour.worksNumber,
      firstName: 'Changed',
      lastName: w.neighbour.lastName,
      sectionId: w.neighbour.sectionId,
    });
    expect(res.status).toBe(404);
    expect((await w.sectionRep.get(`/api/v2/employees/${w.holder.id}`)).body.data.allowedActions).toContain('edit');
  });

  it('does not see other departments', async () => {
    expect((await w.sectionRep.get(`/api/v2/employees/${w.other.id}`)).status).toBe(404);
  });
});
