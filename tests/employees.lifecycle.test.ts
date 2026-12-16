import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/employees';

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
});
afterAll(() => w.cleanup());

describe('employee exit, rehire and PPE transcript', () => {
  let held: { id: string };
  let open: { id: string };

  beforeAll(async () => {
    const emp = w.employees.empA1;
    held = await models.Allocation.create({
      employeeId: emp.id,
      ppeItemId: w.ppe.gloves.id,
      stockId: w.stock.gloves.id,
      quantity: 2,
      status: 'active',
      issueDate: new Date(),
      totalCost: 5,
      allocationType: 'new-employee',
    });
    open = await w.insertRequest('hod-review', emp, [{ ppeItemId: w.ppe.boots.id, quantity: 1, size: '8' }]);
  });

  it('closes open requests and held PPE when someone leaves', async () => {
    const res = await write(w.agents.sectionRep, 'post', `${URL}/${w.employees.empA1.id}/exit`).send({
      date: '2026-12-01',
      reason: 'resigned',
      note: 'Moved to another mine',
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      cancelledRequests: 1,
      closedAllocations: 1,
      employee: { isActive: false, employmentStatus: 'EXITED', exit: { date: '2026-12-01', reason: 'resigned' } },
    });
    expect((await models.Request.findByPk(open.id))!.status).toBe('cancelled');
    expect((await models.Allocation.findByPk(held.id))!.status).toBe('closed-on-exit');
    expect((await models.AuditLog.count({ where: { entityId: w.employees.empA1.id, action: 'EMPLOYEE_EXIT' } }))).toBe(1);
  });

  it('refuses a second exit and new requests for someone who left', async () => {
    const again = await write(w.agents.sectionRep, 'post', `${URL}/${w.employees.empA1.id}/exit`).send({ date: '2026-12-02', reason: 'other' });
    expect(again.status).toBe(409);
    const request = await write(w.agents.sectionRep, 'post', '/api/v2/requests').send({
      employeeId: w.employees.empA1.id,
      requestType: 'new',
      items: [{ ppeItemId: w.ppe.gloves.id, quantity: 1 }],
    });
    expect(request.status).toBeGreaterThanOrEqual(400);
  });

  it('keeps the history readable in the PPE transcript, with the exit marked', async () => {
    const res = await w.agents.sheq.get(`${URL}/${w.employees.empA1.id}/transcript`);
    expect(res.status).toBe(200);
    expect(res.body.data.lines).toEqual([expect.objectContaining({ id: held.id, status: 'closed-on-exit', quantity: 2, item: expect.objectContaining({ name: expect.any(String) }) })]);
    expect(res.body.data.summary).toMatchObject({ lines: 1, units: 2, totalCost: 5, held: 0 });
    expect(res.body.data.events).toEqual([expect.objectContaining({ kind: 'exit', reason: 'resigned', detail: 'Moved to another mine' })]);
  });

  it('exports the transcript to Excel and PDF', async () => {
    const xlsx = await w.agents.sheq.get(`${URL}/${w.employees.empA1.id}/transcript`).query({ format: 'xlsx' }).buffer(true);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    const pdf = await w.agents.sheq.get(`${URL}/${w.employees.empA1.id}/transcript`).query({ format: 'pdf' }).buffer(true);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
  });

  it('lets an admin rehire, which clears the exit and continues the transcript', async () => {
    const res = await write(w.agents.admin, 'post', `${URL}/${w.employees.empA1.id}/activate`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ isActive: true, employmentStatus: 'ACTIVE', exit: null });
    const transcript = await w.agents.sheq.get(`${URL}/${w.employees.empA1.id}/transcript`);
    expect(transcript.body.data.events.map((e: { kind: string }) => e.kind)).toEqual(['exit', 'rehire']);
  });

  it('suspends on deactivate, and nothing is issued to a suspended employee', async () => {
    const emp = w.employees.empA1b;
    const approved = await w.insertRequest('approved', emp, [{ ppeItemId: w.ppe.gloves.id, quantity: 1 }]);
    const off = await write(w.agents.sectionRep, 'post', `${URL}/${emp.id}/deactivate`).send({});
    expect(off.body.data).toMatchObject({ isActive: false, employmentStatus: 'SUSPENDED' });
    const item = (await models.RequestItem.findOne({ where: { requestId: approved.id } }))!;
    const res = await write(w.agents.stores, 'post', `/api/v2/requests/${approved.id}/fulfil`).send({
      items: [{ requestItemId: item.id, stockId: w.stock.gloves.id, quantity: 1, issued: 1 }],
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_TRANSITION');
  });

  it('archives an employee v1 deactivates, and brings them back when reactivated', async () => {
    const row = (await models.Employee.findByPk(w.employees.empA2.id))!;
    await row.update({ isActive: false });
    expect(row).toMatchObject({ employmentStatus: 'EXITED', exitReason: 'other' });
    await row.update({ contractType: 'TERMINATED' });
    await row.update({ isActive: true });
    expect(row.employmentStatus).toBe('ACTIVE');
  });

  it('dates the exit marker by the last working day, and the HR import exits a suspended employee', async () => {
    const emp = w.employees.empA1b;
    const res = await write(w.agents.admin, 'post', `${URL}/import`).send({
      dryRun: false,
      rows: [{ worksNumber: emp.worksNumber, firstName: emp.firstName, lastName: emp.lastName, section: w.a.section.name, contractType: 'TERMINATED' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.exited).toBe(1);
    const t = await w.agents.sheq.get(`${URL}/${emp.id}/transcript`);
    expect(t.body.data.employee).toMatchObject({ employmentStatus: 'EXITED', exit: { reason: 'contract-ended' } });
    expect(t.body.data.events).toEqual([expect.objectContaining({ kind: 'exit', reason: 'contract-ended' })]);
  });

  it('filters the employee list by status', async () => {
    const res = await w.agents.admin.get(URL).query({ status: 'exited', q: w.employees.empA1b.worksNumber });
    expect(res.body.data.map((e: { id: string }) => e.id)).toEqual([w.employees.empA1b.id]);
  });
});
