import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { write } from './helpers';
import { createRequestWorld, type RequestWorld } from './requests.fixtures';

let w: RequestWorld;
const URL = '/api/v2/requests';
type Agent = RequestWorld['agents'][keyof RequestWorld['agents']];

const raise = (agent: Agent, extra: object = {}) =>
  write(agent, 'post', URL).send({
    employeeId: w.employees.empA1.id,
    requestType: 'new',
    items: [{ ppeItemId: w.ppe.gloves.id, quantity: 1 }],
    ...extra,
  });

beforeAll(async () => {
  await prepareV2();
  w = await createRequestWorld();
});
afterAll(() => w.cleanup());

describe('one-step submit', () => {
  it("counts the section rep's confirmed submission as their approval", async () => {
    const res = await raise(w.agents.sectionRep, { confirmed: true });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('hod-review');
    const saved = (await models.Request.findByPk(res.body.data.id))!;
    expect(saved.sectionRepApproverId).toBe(w.users.sectionRep.id);
    expect(saved.sectionRepComment).toBe('Confirmed by the section rep on submission');
    expect(saved.sectionRepApprovalDate).toBeTruthy();
  });

  it('leaves an unconfirmed request with the section rep, as before', async () => {
    const res = await raise(w.agents.sectionRep);
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
  });

  it("does not treat someone else's confirmation as the section rep's approval", async () => {
    const res = await raise(w.agents.admin, { confirmed: true });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
  });
});
