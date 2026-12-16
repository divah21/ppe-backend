import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const { withoutMuted } = require('../helpers/email_helper') as { withoutMuted: (kind: string, to: string | string[]) => Promise<string[]> };

const URL = '/api/v2/email-preferences';
const fx = createFixtures();
let w: Awaited<ReturnType<typeof world>>;

const world = async () => {
  const org = await fx.org();
  const emp = await fx.employee(org.section.id, { email: `${fx.tag}.rep@example.test` });
  const rep = await fx.user('section-rep', { sectionId: org.section.id, employeeId: emp.id });
  return { emp, rep, agent: await signIn(rep.username) };
};

beforeAll(async () => {
  await prepareV2();
  w = await world();
}, 60_000);
afterAll(() => fx.cleanup());

describe('email preferences', () => {
  it('starts with every email on', async () => {
    const res = await w.agent.get(URL);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { kind: 'approvals', label: 'Requests waiting for my approval', emailed: true },
      { kind: 'rejected', label: 'Requests that are rejected', emailed: true },
      { kind: 'issued', label: 'PPE issued or ready to collect', emailed: true },
      { kind: 'moves', label: 'Employees moving between departments', emailed: true },
    ]);
  });

  it('mutes and unmutes one kind for the caller only', async () => {
    const off = await write(w.agent, 'put', URL).send({ kind: 'issued', emailed: false });
    expect(off.status).toBe(200);
    expect(off.body.data.find((p: { kind: string }) => p.kind === 'issued').emailed).toBe(false);
    // Repeating the same change is harmless
    expect((await write(w.agent, 'put', URL).send({ kind: 'issued', emailed: false })).status).toBe(200);

    const mine = w.emp.email.toUpperCase();
    expect(await withoutMuted('issued', `${mine}, other@example.test`)).toEqual(['other@example.test']);
    expect(await withoutMuted('rejected', [mine])).toEqual([mine]);

    // A mute on an account that is no longer active stops applying
    await models.User.update({ isActive: false }, { where: { id: w.rep.id } });
    expect(await withoutMuted('issued', [mine])).toEqual([mine]);
    await models.User.update({ isActive: true }, { where: { id: w.rep.id } });

    await write(w.agent, 'put', URL).send({ kind: 'issued', emailed: true });
    expect(await withoutMuted('issued', [mine])).toEqual([mine]);
  });

  it('refuses an unknown kind', async () => {
    const res = await write(w.agent, 'put', URL).send({ kind: 'everything', emailed: false });
    expect(res.status).toBe(422);
  });
});
