import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models, type Row } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
let w: Awaited<ReturnType<typeof world>>;
let graceRow: Record<string, unknown> | null = null;

const world = async () => {
  const a = await fx.org();
  const b = await fx.org();
  const fitter = await fx.make('JobTitle', { name: `${fx.tag}-Fitter`, sectionId: a.section.id });
  const driver = await fx.make('JobTitle', { name: `${fx.tag}-Driver`, sectionId: b.section.id });
  const boots = await fx.make('PPEItem', { itemCode: `${fx.tag}-BOOT`, name: `${fx.tag} Boots`, category: 'FEET' });
  const helmet = await fx.make('PPEItem', { itemCode: `${fx.tag}-HELM`, name: `${fx.tag} Helmet`, category: 'HEAD' });
  await fx.make('JobTitlePPEMatrix', { jobTitleId: fitter.id, ppeItemId: boots.id, quantityRequired: 1, isActive: true });
  await fx.make('SectionPPEMatrix', { sectionId: b.section.id, ppeItemId: helmet.id, quantityRequired: 2, isActive: true });
  // Required before and after the move, and never issued: missing all along, so no grace
  const gloves = await fx.make('PPEItem', { itemCode: `${fx.tag}-GLOV`, name: `${fx.tag} Gloves`, category: 'HAND' });
  for (const section of [a.section, b.section]) {
    await fx.make('SectionPPEMatrix', { sectionId: section.id, ppeItemId: gloves.id, quantityRequired: 1, isActive: true });
  }
  // Issued outside any matrix, so a move never marks it
  const jacket = await fx.make('PPEItem', { itemCode: `${fx.tag}-JACK`, name: `${fx.tag} Jacket`, category: 'BODY' });

  const emp = await fx.employee(a.section.id, { jobTitleId: fitter.id });
  const allocation = await fx.make('Allocation', { employeeId: emp.id, ppeItemId: boots.id, quantity: 1, issueDate: new Date() });
  const extra = await fx.make('Allocation', { employeeId: emp.id, ppeItemId: jacket.id, quantity: 1, issueDate: new Date() });
  const admin = await signIn((await fx.user('admin')).username);
  const deptRep = await signIn((await fx.user('department-rep', { departmentId: a.department.id })).username);
  return { a, b, fitter, driver, boots, helmet, gloves, jacket, emp, allocation, extra, admin, deptRep };
};

const body = (emp: Row, overrides: Record<string, unknown>) => ({
  worksNumber: emp.worksNumber,
  firstName: emp.firstName,
  lastName: emp.lastName,
  sectionId: emp.sectionId,
  jobTitleId: emp.jobTitleId,
  ...overrides,
});

const complianceOf = async (worksNumber: string) => {
  const res = await w.admin.get('/api/v2/allocations/compliance').query({ q: worksNumber });
  expect(res.status).toBe(200);
  return res.body.data[0];
};

const setGrace = (days: number) => write(w.admin, 'put', '/api/v2/settings/allocation').send({ transferGraceDays: days });

beforeAll(async () => {
  await prepareV2();
  const stored = await models.Setting.findOne({ where: { category: 'allocation', key: 'transferGraceDays' } });
  graceRow = stored ? stored.get({ plain: true }) : null;
  w = await world();
}, 60_000);

afterAll(async () => {
  await models.Setting.destroy({ where: { category: 'allocation', key: 'transferGraceDays' } });
  if (graceRow) await models.Setting.create(graceRow);
  const requests = await models.Request.findAll({ where: { employeeId: w.emp.id }, attributes: ['id'] });
  for (const r of requests) {
    await models.RequestItem.destroy({ where: { requestId: r.id } });
    fx.track('Request', r.id);
  }
  await fx.cleanup();
});

describe('transfer adopts the new PPE matrix', () => {
  it('previews the items to issue with their quantities and sizes', async () => {
    const res = await w.admin.get(`/api/v2/employees/${w.emp.id}/transfer-preview`).query({ sectionId: w.b.section.id, jobTitleId: w.driver.id });
    expect(res.status).toBe(200);
    const byName = (x: { name: string }, y: { name: string }) => x.name.localeCompare(y.name);
    expect(res.body.data.matrix.toIssue.sort(byName)).toEqual([
      { id: w.gloves.id, name: w.gloves.name, quantity: 1, hasSizeVariants: false, sizes: [] },
      { id: w.helmet.id, name: w.helmet.name, quantity: 2, hasSizeVariants: false, sizes: [] },
    ]);
    expect(res.body.data.canRaiseRequests).toBe(true);
    expect(res.body.data.matrix.notRequired).toEqual([{ id: w.boots.id, name: w.boots.name }]);
  });

  it('does not let a department rep raise a request through a move', async () => {
    const res = await write(w.deptRep, 'put', `/api/v2/employees/${w.emp.id}`).send(
      body(w.emp, { raiseItems: [{ ppeItemId: w.gloves.id, quantity: 1 }], jobTitleId: null })
    );
    expect(res.status).toBe(403);
    expect((await models.Employee.findByPk(w.emp.id))!.jobTitleId).toBe(w.fitter.id);
  });

  it('refuses to request an item outside the new matrix and leaves the employee where they were', async () => {
    const res = await write(w.admin, 'put', `/api/v2/employees/${w.emp.id}`).send(
      body(w.emp, { sectionId: w.b.section.id, jobTitleId: w.driver.id, raiseItems: [{ ppeItemId: w.boots.id, quantity: 1 }] })
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details.fieldErrors.raiseItems).toBeTruthy();
    expect((await models.Employee.findByPk(w.emp.id))!.sectionId).toBe(w.a.section.id);
  });

  it('marks items no longer needed and raises a request for the new ones in the same save', async () => {
    const res = await write(w.admin, 'put', `/api/v2/employees/${w.emp.id}`).send(
      body(w.emp, {
        sectionId: w.b.section.id,
        jobTitleId: w.driver.id,
        notRequiredItemIds: [w.boots.id, w.jacket.id],
        raiseItems: [{ ppeItemId: w.helmet.id, quantity: 2 }],
      })
    );
    expect(res.status).toBe(200);
    const { transfer } = res.body.data;
    expect(transfer).toMatchObject({ sectionChanged: true, notRequired: 1 });

    expect((await models.Allocation.findByPk(w.allocation.id))!.status).toBe('not-required');
    expect((await models.Allocation.findByPk(w.extra.id))!.status).toBe('active');
    const request = await models.Request.findByPk(transfer.requestId, { include: [{ model: models.RequestItem, as: 'items' }] });
    expect(request).toMatchObject({ status: 'pending', requestType: 'new', sectionId: w.b.section.id, employeeId: w.emp.id });
    expect(request!.items.map((i: Row) => [i.ppeItemId, i.quantity, i.reason])).toEqual([
      [w.helmet.id, 2, 'Transfer: new role requirements'],
    ]);
  });

  it('counts newly required items as settling, not missing, during the grace period', async () => {
    expect(await complianceOf(w.emp.worksNumber)).toMatchObject({ required: 1, missing: 1, settling: 1, level: 'none' });
    expect((await setGrace(0)).status).toBe(200);
    expect(await complianceOf(w.emp.worksNumber)).toMatchObject({ required: 2, missing: 2, settling: 0 });
  });

  it('offers only a return, not a renewal, for an item no longer required', async () => {
    const stores = await signIn((await fx.user('stores')).username);
    const res = await write(stores, 'post', `/api/v2/allocations/${w.allocation.id}/renew`).send({});
    expect(res.status).toBe(409);
    expect((await models.Allocation.findByPk(w.allocation.id))!.status).toBe('not-required');
  });

  it('does nothing extra when the save is not a move', async () => {
    const before = await models.Request.count({ where: { employeeId: w.emp.id } });
    const emp = await models.Employee.findByPk(w.emp.id);
    const res = await write(w.admin, 'put', `/api/v2/employees/${w.emp.id}`).send(
      body(emp!, { firstName: 'Renamed', raiseItems: [{ ppeItemId: w.helmet.id, quantity: 1 }] })
    );
    expect(res.status).toBe(200);
    expect(res.body.data.transfer).toBeNull();
    expect(await models.Request.count({ where: { employeeId: w.emp.id } })).toBe(before);
  });
});
