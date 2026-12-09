import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { base32Decode, hotp, matchTotp, timeStep } from '../src/core/totp';
import { prepareV2 } from '../src/v2';
import { ORIGIN, PASSWORD, app, createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
type Agent = ReturnType<typeof request.agent>;

const codeFor = (secret: string, offset = 0) => hotp(base32Decode(secret), timeStep() + offset);

const setRequired = (on: boolean) =>
  models.Setting.destroy({ where: { category: 'security', key: 'requireTwoFactor' } }).then(() =>
    on ? models.Setting.create({ category: 'security', key: 'requireTwoFactor', value: 'true', valueType: 'boolean' }) : undefined
  );

const login = (agent: Agent, username: string, password = PASSWORD) =>
  agent.post('/api/v2/auth/login').set('Origin', ORIGIN).send({ username, password });

/** Turns 2FA on through the account screens and returns the secret and recovery codes. */
const enrolFromAccount = async (agent: Agent) => {
  const setup = await write(agent, 'post', '/api/v2/auth/mfa/setup');
  expect(setup.status).toBe(200);
  const secret = setup.body.data.secret as string;
  const confirm = await write(agent, 'post', '/api/v2/auth/mfa/setup/confirm').send({ code: codeFor(secret) });
  expect(confirm.status).toBe(200);
  return { secret, recoveryCodes: confirm.body.data.recoveryCodes as string[] };
};

beforeAll(async () => {
  await prepareV2();
  await setRequired(false);
});
afterAll(async () => {
  await setRequired(false);
  await fx.cleanup();
});

describe('TOTP (RFC 6238)', () => {
  // Appendix B vectors: SHA-1 secret "12345678901234567890", 8 digits
  const key = Buffer.from('12345678901234567890');
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ])('matches the vector at T=%i', (seconds, expected) => {
    expect(hotp(key, Math.floor(seconds / 30), 8)).toBe(expected);
  });

  it('accepts one step of drift either way and nothing further', () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    const now = 1_700_000_000_000;
    const step = timeStep(now);
    const at = (s: number) => hotp(base32Decode(secret), s);
    expect(matchTotp(secret, at(step), now)).toBe(step);
    expect(matchTotp(secret, at(step - 1), now)).toBe(step - 1);
    expect(matchTotp(secret, at(step + 1), now)).toBe(step + 1);
    expect(matchTotp(secret, at(step - 2), now)).toBeNull();
    expect(matchTotp(secret, 'abcdef', now)).toBeNull();
  });
});

describe('two-factor sign-in', () => {
  it('signs in with the password alone while 2FA is off and not required', async () => {
    const user = await fx.user('stores');
    const res = await login(request.agent(app), user.username);
    expect(res.status).toBe(200);
    expect(res.body.data.username).toBe(user.username);
  });

  it('turns on from the account, then asks for a code at sign-in that works once', async () => {
    const user = await fx.user('stores');
    const agent = await signIn(user.username);
    const { secret } = await enrolFromAccount(agent);
    expect((await agent.get('/api/v2/auth/mfa')).body.data).toMatchObject({ enabled: true, required: false, recoveryCodesLeft: 10 });

    const next = request.agent(app);
    const stage = await login(next, user.username);
    expect(stage.status).toBe(200);
    expect(stage.body.data).toEqual({ mfa: 'verify' });
    expect(String(stage.headers['set-cookie'])).not.toMatch(/ppe_at=/);
    expect((await next.get('/api/v2/auth/me')).status).toBe(401);

    // The code used to confirm set-up cannot be replayed
    const replay = await write(next, 'post', '/api/v2/auth/mfa/verify').send({ code: codeFor(secret) });
    expect(replay.status).toBe(422);
    const ok = await write(next, 'post', '/api/v2/auth/mfa/verify').send({ code: codeFor(secret, 1) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.username).toBe(user.username);
    expect((await next.get('/api/v2/auth/me')).status).toBe(200);
  });

  it('accepts each recovery code once', async () => {
    const user = await fx.user('stores');
    const { recoveryCodes } = await enrolFromAccount(await signIn(user.username));
    expect(recoveryCodes).toHaveLength(10);

    const first = request.agent(app);
    await login(first, user.username);
    expect((await write(first, 'post', '/api/v2/auth/mfa/verify').send({ code: recoveryCodes[0]!.toUpperCase() })).status).toBe(200);
    const entry = await models.AuditLog.findOne({ where: { userId: user.id, action: 'MFA_RECOVERY_CODE_USED' } });
    expect(entry).not.toBeNull();

    const again = request.agent(app);
    await login(again, user.username);
    expect((await write(again, 'post', '/api/v2/auth/mfa/verify').send({ code: recoveryCodes[0] })).status).toBe(422);
  });

  it('spends the challenge after five wrong codes', async () => {
    const user = await fx.user('stores');
    const { secret } = await enrolFromAccount(await signIn(user.username));
    const agent = request.agent(app);
    await login(agent, user.username);
    for (let i = 0; i < 4; i++) {
      expect((await write(agent, 'post', '/api/v2/auth/mfa/verify').send({ code: '000000' })).status).toBe(422);
    }
    const last = await write(agent, 'post', '/api/v2/auth/mfa/verify').send({ code: '000000' });
    expect(last.status).toBe(401);
    expect((await write(agent, 'post', '/api/v2/auth/mfa/verify').send({ code: codeFor(secret, 1) })).status).toBe(401);
    expect(await models.AuditLog.count({ where: { userId: user.id, action: 'MFA_FAILED' } })).toBe(5);
  });

  it('counts guesses sent in parallel against the same five tries', async () => {
    const user = await fx.user('stores');
    await enrolFromAccount(await signIn(user.username));
    const agent = request.agent(app);
    await login(agent, user.username);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => write(agent, 'post', '/api/v2/auth/mfa/verify').send({ code: '000000' }))
    );
    expect(results.filter((r) => r.status === 422).length).toBeLessThanOrEqual(4);
    expect(await models.AuditLog.count({ where: { userId: user.id, action: 'MFA_FAILED' } })).toBeLessThanOrEqual(5);
  });

  it('ends classic sessions once the account has 2FA', async () => {
    const user = await fx.user('stores');
    const classic = await request(app).post('/api/v1/auth/login').set('Origin', ORIGIN).send({ username: user.username, password: PASSWORD });
    expect(classic.status).toBe(200);
    await enrolFromAccount(await signIn(user.username));
    const refresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', ORIGIN)
      .send({ refreshToken: classic.body.data.refreshToken });
    expect(refresh.status).toBe(401);
  });

  it('ignores the old two-factor toggle the classic settings page wrote', async () => {
    await models.Setting.create({ category: 'security', key: 'twoFactorAuth', value: 'true', valueType: 'boolean' });
    try {
      const user = await fx.user('stores');
      expect((await login(request.agent(app), user.username)).body.data.username).toBe(user.username);
    } finally {
      await models.Setting.destroy({ where: { category: 'security', key: 'twoFactorAuth' } });
    }
  });

  it('needs the password to turn 2FA off or replace recovery codes', async () => {
    const user = await fx.user('stores');
    const agent = await signIn(user.username);
    await enrolFromAccount(agent);
    expect((await write(agent, 'post', '/api/v2/auth/mfa/recovery-codes').send({ password: 'wrong' })).status).toBe(422);
    const fresh = await write(agent, 'post', '/api/v2/auth/mfa/recovery-codes').send({ password: PASSWORD });
    expect(fresh.body.data.recoveryCodes).toHaveLength(10);
    const off = await write(agent, 'post', '/api/v2/auth/mfa/disable').send({ password: PASSWORD });
    expect(off.status).toBe(200);
    expect(off.body.data.enabled).toBe(false);
    expect((await login(request.agent(app), user.username)).body.data.username).toBe(user.username);
    expect((await write(agent, 'post', '/api/v2/auth/mfa/disable').send({ password: PASSWORD })).status).toBe(409);
  });
});

describe('when the admin requires two-factor sign-in', () => {
  let admin: Awaited<ReturnType<typeof fx.user>>;
  let adminAgent: Agent;

  beforeAll(async () => {
    admin = await fx.user('admin');
    adminAgent = await signIn(admin.username);
  });
  afterAll(() => setRequired(false));

  it('refuses until the admin has 2FA themselves, then ends password-only sessions', async () => {
    const other = await fx.user('stores');
    const otherAgent = await signIn(other.username);

    const refused = await write(adminAgent, 'put', '/api/v2/settings/security').send({ requireTwoFactor: true });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.fieldErrors.requireTwoFactor[0]).toMatch(/your own account first/);

    await enrolFromAccount(adminAgent);
    const on = await write(adminAgent, 'put', '/api/v2/settings/security').send({ requireTwoFactor: true });
    expect(on.status).toBe(200);
    expect((await otherAgent.get('/api/v2/auth/me')).status).toBe(401);
    expect((await adminAgent.get('/api/v2/auth/me')).status).toBe(200);
  });

  it('makes people without an authenticator set one up before the session starts', async () => {
    await setRequired(true);
    const user = await fx.user('section-rep', { mustChangePassword: true });
    const agent = request.agent(app);
    expect((await login(agent, user.username)).body.data).toEqual({ mfa: 'enrol' });
    expect((await write(agent, 'post', '/api/v2/auth/mfa/verify').send({ code: '123456' })).status).toBe(401);

    const start = await write(agent, 'post', '/api/v2/auth/mfa/enrol/start');
    expect(start.status).toBe(200);
    expect(start.body.data.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const done = await write(agent, 'post', '/api/v2/auth/mfa/enrol').send({ code: codeFor(start.body.data.secret) });
    expect(done.status).toBe(200);
    expect(done.body.data.recoveryCodes).toHaveLength(10);
    expect(done.body.data.me.mustChangePassword).toBe(true);
    // The temporary password still has to be replaced before anything else
    expect((await agent.get('/api/v2/users')).status).toBe(403);

    const [stored] = await sequelize.query<{ secret_enc: string }>('SELECT secret_enc FROM user_mfa WHERE user_id = :id', {
      replacements: { id: user.id },
      type: 'SELECT' as never,
    });
    expect(stored!.secret_enc).not.toContain(start.body.data.secret);
  });

  it('cannot be turned off by the user while required', async () => {
    await setRequired(true);
    const user = await fx.user('stores');
    const agent = request.agent(app);
    await login(agent, user.username);
    const start = await write(agent, 'post', '/api/v2/auth/mfa/enrol/start');
    await write(agent, 'post', '/api/v2/auth/mfa/enrol').send({ code: codeFor(start.body.data.secret) });
    const off = await write(agent, 'post', '/api/v2/auth/mfa/disable').send({ password: PASSWORD });
    expect(off.status).toBe(409);
  });

  it('blocks the classic password-only sign-in', async () => {
    await setRequired(true);
    const user = await fx.user('stores');
    const res = await request(app).post('/api/v1/auth/login').set('Origin', ORIGIN).send({ username: user.username, password: PASSWORD });
    expect(res.status).toBe(403);
  });
});

describe('admin reset of two-factor sign-in', () => {
  it('clears the authenticator, ends sessions and shows the status in the users list', async () => {
    await setRequired(false);
    const admin = await fx.user('admin');
    const adminAgent = await signIn(admin.username);
    const user = await fx.user('stores');
    const userAgent = await signIn(user.username);
    await enrolFromAccount(userAgent);

    const listed = await adminAgent.get(`/api/v2/users?q=${user.username}`);
    expect(listed.body.data[0]).toMatchObject({ id: user.id, twoFactorEnabled: true });

    const reset = await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-two-factor`);
    expect(reset.status).toBe(200);
    expect(reset.body.data.twoFactorEnabled).toBe(false);
    expect((await userAgent.get('/api/v2/auth/me')).status).toBe(401);
    expect(await models.AuditLog.count({ where: { userId: admin.id, action: 'MFA_RESET' } })).toBe(1);

    expect((await write(adminAgent, 'post', `/api/v2/users/${user.id}/reset-two-factor`)).status).toBe(409);
    expect((await write(adminAgent, 'post', `/api/v2/users/${admin.id}/reset-two-factor`)).status).toBe(409);
    expect((await write(userAgent, 'post', `/api/v2/users/${user.id}/reset-two-factor`)).status).toBe(401);
  });
});
