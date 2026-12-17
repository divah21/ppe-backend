import request from 'supertest';
import { Op } from 'sequelize';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { issuePasswordToken } from '../src/core/password-tokens';
import { prepareV2 } from '../src/v2';
import { ORIGIN, app, createFixtures, signIn, write } from './helpers';

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const transporter = require('../helpers/mailer_transport.js');

type Agent = Awaited<ReturnType<typeof signIn>>;
type Mail = { to: string; subject: string; html: string; text: string };

const fx = createFixtures();
const TOUCHED = ['users', 'notifications'];
let snapshot: Array<Record<string, unknown>> = [];
let adminAgent: Agent;
let section: Awaited<ReturnType<typeof fx.org>>['section'];
let sectionRepRole: string;
let sent: ReturnType<typeof vi.spyOn>;
let n = 0;

const mails = () => sent.mock.calls.map((c) => c[0] as Mail);
const linkIn = (mail: Mail) => {
  const match = mail.text.match(/\/v2\/set-password#token=([A-Za-z0-9_-]+)/);
  if (!match) throw new Error('No set-password link in the email');
  return match[1]!;
};
const post = (path: string, body: object) => request(app).post(`/api/v2/auth/password-links${path}`).set('Origin', ORIGIN).send(body);
const setSettings = (category: string, body: object) => write(adminAgent, 'put', `/api/v2/settings/${category}`).send(body);

const newUser = async (email: string | null = `${fx.tag}-${++n}@example.test`) => {
  const employee = await fx.employee(section.id, { email });
  const res = await write(adminAgent, 'post', '/api/v2/users').send({
    employeeId: employee.id,
    username: `${fx.tag}-u${n++}`,
    roleId: sectionRepRole,
    sectionId: section.id,
  });
  expect(res.status).toBe(201);
  fx.track('User', res.body.data.id);
  return res.body.data;
};

beforeAll(async () => {
  await prepareV2();
  snapshot = (await models.Setting.findAll({ where: { category: { [Op.in]: TOUCHED } } })).map((r) => r.get({ plain: true }));
  adminAgent = await signIn((await fx.user('admin')).username);
  ({ section } = await fx.org());
  sectionRepRole = (await fx.role('section-rep')).id;
  await setSettings('users', { welcomeEmailEnabled: true, passwordResetExpiry: 24 });
  await setSettings('notifications', { emailNotifications: true });
});

beforeEach(() => {
  sent = vi.spyOn(transporter, 'sendMail').mockResolvedValue({ messageId: 'test' });
});
afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await models.Setting.destroy({ where: { category: { [Op.in]: TOUCHED } } });
  if (snapshot.length) await models.Setting.bulkCreate(snapshot);
  await fx.cleanup();
});

describe('account invite', () => {
  it('emails a set-password link instead of a temporary password', async () => {
    const user = await newUser();
    expect(user.temporaryPassword).toBeUndefined();
    expect(user.access).toMatchObject({ method: 'link', purpose: 'invite', email: user.employee.email });
    expect(user.invite).toMatchObject({ expired: false });
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.subject).toBe('Set up your PPE System account');
    expect(mails()[0]!.to).toBe(user.employee.email);

    // Only the hash is stored
    const token = linkIn(mails()[0]!);
    const [rows] = await sequelize.query('SELECT token_hash FROM password_tokens WHERE user_id = :id', { replacements: { id: user.id } });
    expect(JSON.stringify(rows)).not.toContain(token);

    // No password works until the link is used
    const login = await request(app).post('/api/v2/auth/login').set('Origin', ORIGIN).send({ username: user.username, password: 'x' });
    expect(login.status).toBe(401);
  });

  it('shows who the link is for, then sets the password once and marks the account active', async () => {
    const user = await newUser();
    const token = linkIn(mails()[0]!);

    const inspect = await post('/inspect', { token });
    expect(inspect.status).toBe(200);
    expect(inspect.body.data).toEqual({ firstName: expect.any(String), username: user.username, purpose: 'invite', expiresAt: expect.any(String) });

    const weak = await post('/redeem', { token, newPassword: 'short' });
    expect(weak.status).toBe(422);

    const res = await post('/redeem', { token, newPassword: 'Chosen-pass-123' });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ username: user.username });

    const agent = await signIn(user.username, 'Chosen-pass-123');
    expect((await agent.get('/api/v2/auth/me')).body.data.mustChangePassword).toBe(false);
    expect((await adminAgent.get(`/api/v2/users/${user.id}`)).body.data.invite).toBeNull();

    expect((await post('/redeem', { token, newPassword: 'Another-pass-456' })).status).toBe(400);
    expect((await post('/inspect', { token })).status).toBe(400);

    const audit = await models.AuditLog.findOne({ where: { entityId: user.id, action: 'PASSWORD_SET' } });
    expect(audit).not.toBeNull();
    const logged = JSON.stringify(await models.AuditLog.findAll({ where: { entityId: user.id } }));
    expect(logged).not.toContain(token);
  });

  it('gives the same answer for unknown, malformed and expired links', async () => {
    const user = await newUser();
    const token = linkIn(mails()[0]!);
    await sequelize.query(`UPDATE password_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = :id`, {
      replacements: { id: user.id },
    });

    const answers = await Promise.all([
      post('/inspect', { token }),
      post('/inspect', { token: 'x'.repeat(43) }),
      post('/inspect', { token: 'short' }),
      post('/redeem', { token, newPassword: 'Chosen-pass-123' }),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/invalid or has expired/);
    }
    expect((await adminAgent.get(`/api/v2/users/${user.id}`)).body.data.invite).toMatchObject({ expired: true });
  });

  it('resending cancels the older link', async () => {
    const user = await newUser();
    const first = linkIn(mails()[0]!);
    const res = await write(adminAgent, 'post', `/api/v2/users/${user.id}/invite`);
    expect(res.status).toBe(200);
    expect(res.body.data.access).toMatchObject({ method: 'link', purpose: 'invite' });
    const second = linkIn(mails()[1]!);
    expect(second).not.toBe(first);

    expect((await post('/inspect', { token: first })).status).toBe(400);
    expect((await post('/inspect', { token: second })).status).toBe(200);
    expect(await models.AuditLog.count({ where: { entityId: user.id, action: 'INVITE_SENT' } })).toBe(1);
  });

  it('will not resend an invite to someone already set up', async () => {
    const user = await newUser();
    await post('/redeem', { token: linkIn(mails()[0]!), newPassword: 'Chosen-pass-123' });
    await signIn(user.username, 'Chosen-pass-123');
    expect((await write(adminAgent, 'post', `/api/v2/users/${user.id}/invite`)).status).toBe(409);
  });

  it('falls back to a temporary password with the reason when there is no email or email is off', async () => {
    const noEmail = await newUser(null);
    expect(noEmail.access).toEqual({ method: 'temporary', reason: 'noEmail' });
    expect(noEmail.temporaryPassword).toMatch(/^\w{4}-\w{4}-\w{4}$/);
    expect(noEmail.invite).toBeNull();
    expect((await write(adminAgent, 'post', `/api/v2/users/${noEmail.id}/invite`)).status).toBe(409);

    await setSettings('users', { welcomeEmailEnabled: false });
    try {
      const off = await newUser();
      expect(off.access).toEqual({ method: 'temporary', reason: 'emailDisabled' });
      expect(mails()).toHaveLength(0);
    } finally {
      await setSettings('users', { welcomeEmailEnabled: true });
    }
  });

  it('falls back to a temporary password when the email cannot be sent', async () => {
    sent.mockRejectedValue(new Error('SMTP down'));
    const user = await newUser();
    expect(user.access).toEqual({ method: 'temporary', reason: 'sendFailed' });
    expect(user.invite).toBeNull();
    await signIn(user.username, user.temporaryPassword);
  });
});

describe('admin password reset', () => {
  const activeUser = async () => {
    const user = await newUser();
    await post('/redeem', { token: linkIn(mails()[0]!), newPassword: 'Chosen-pass-123' });
    sent.mockClear();
    return user;
  };

  it('emails a reset link that expires after the configured hours and ends sessions', async () => {
    const user = await activeUser();
    const agent = await signIn(user.username, 'Chosen-pass-123');

    const res = await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-password`);
    expect(res.status).toBe(200);
    expect(res.body.data.temporaryPassword).toBeUndefined();
    expect(res.body.data.access).toMatchObject({ method: 'link', purpose: 'reset' });
    const hours = (new Date(res.body.data.access.expiresAt).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    expect(mails()[0]!.subject).toBe('Reset your PPE System password');
    expect((await adminAgent.get(`/api/v2/users/${user.id}`)).body.data).toMatchObject({ invite: null, resetLink: { expired: false } });

    expect((await agent.get('/api/v2/auth/me')).status).toBe(401);
    // The old password stops working at once
    const old = await request(app).post('/api/v2/auth/login').set('Origin', ORIGIN).send({ username: user.username, password: 'Chosen-pass-123' });
    expect(old.status).toBe(401);

    const token = linkIn(mails()[0]!);
    expect((await post('/inspect', { token })).body.data.purpose).toBe('reset');
    expect((await post('/redeem', { token, newPassword: 'Fresh-pass-789' })).status).toBe(200);
    await signIn(user.username, 'Fresh-pass-789');
  });

  it('issues a temporary password when asked to, cancelling open links', async () => {
    const user = await activeUser();
    await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-password`);
    const link = linkIn(mails()[0]!);

    const res = await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-password`).send({ method: 'temporary' });
    expect(res.body.data.access).toEqual({ method: 'temporary', reason: 'requested' });
    expect((await post('/inspect', { token: link })).status).toBe(400);
    await signIn(user.username, res.body.data.temporaryPassword);
  });

  it('re-sends the invite for someone who has not set up their account', async () => {
    const user = await newUser();
    const res = await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-password`);
    expect(res.body.data.access).toMatchObject({ method: 'link', purpose: 'invite' });
  });
});

describe('review fixes', () => {
  it('keeps a temporary password working when a resent invite cannot be emailed', async () => {
    const user = await newUser(null);
    await models.Employee.update({ email: `${fx.tag}-late@example.test` }, { where: { id: user.employee.id } });
    sent.mockRejectedValue(new Error('SMTP down'));
    expect((await write(adminAgent, 'post', `/api/v2/users/${user.id}/invite`)).status).toBe(409);
    await signIn(user.username, user.temporaryPassword);
  });

  it('will not resend an invite once the password is set, even before the first sign-in', async () => {
    const user = await newUser();
    await post('/redeem', { token: linkIn(mails()[0]!), newPassword: 'Chosen-pass-123' });
    expect((await write(adminAgent, 'post', `/api/v2/users/${user.id}/invite`)).status).toBe(409);
    await signIn(user.username, 'Chosen-pass-123');
  });

  it('refuses links for inactive accounts', async () => {
    const user = await newUser();
    await models.User.update({ isActive: false }, { where: { id: user.id } });
    expect((await write(adminAgent, 'post', `/api/v2/users/${user.id}/invite`)).status).toBe(409);
    expect((await post('/inspect', { token: linkIn(mails()[0]!) })).status).toBe(400);
  });

  it('answers a missing token like any bad link', async () => {
    const res = await post('/redeem', { newPassword: 'Chosen-pass-123' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/invalid or has expired/);
  });

  it('cancels open links when the password is changed another way', async () => {
    const user = await newUser();
    await post('/redeem', { token: linkIn(mails()[0]!), newPassword: 'Chosen-pass-123' });
    const { token } = await issuePasswordToken(user.id, 'reset', 1, null);
    const agent = await signIn(user.username, 'Chosen-pass-123');
    const res = await write(agent, 'post', '/api/v2/auth/change-password').send({ currentPassword: 'Chosen-pass-123', newPassword: 'Other-pass-456' });
    expect(res.status).toBe(200);
    expect((await post('/inspect', { token })).status).toBe(400);
  });

  it('keeps a password set from the link while its email was still being sent', async () => {
    sent.mockImplementation(async (mail: Mail) => {
      expect((await post('/redeem', { token: linkIn(mail), newPassword: 'Quick-pass-123' })).status).toBe(200);
      return { messageId: 'test' };
    });
    const user = await newUser();
    await signIn(user.username, 'Quick-pass-123');
  });

  it('tells the person a reset email is from an administrator and the old password has stopped working', async () => {
    const user = await newUser();
    await post('/redeem', { token: linkIn(mails()[0]!), newPassword: 'Chosen-pass-123' });
    await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-password`).send({});
    const reset = mails().at(-1)!;
    expect(reset.text).toMatch(/administrator has reset/);
    expect(reset.text).not.toMatch(/will not change/);
  });
});

describe('rate limits', () => {
  it('stops repeated bad links from one address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await post('/inspect', { token: `bad-${i}`.padEnd(43, 'x') })).status);
    expect(statuses).toContain(429);
    expect(statuses.indexOf(429)).toBeGreaterThan(20);
  });
});
