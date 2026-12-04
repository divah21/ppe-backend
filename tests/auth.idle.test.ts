import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { models, sequelize } from '../src/core/db';
import { prepareV2 } from '../src/v2';
import { ORIGIN, PASSWORD, app, createFixtures } from './helpers';

const fx = createFixtures();
let username: string;
let saved: { value: string | null; updatedBy: string | null } | null = null;

const setTimeoutSetting = async (value: string | null) => {
  await models.Setting.destroy({ where: { category: 'security', key: 'sessionTimeout' } });
  if (value !== null) {
    await models.Setting.create({ category: 'security', key: 'sessionTimeout', value, valueType: 'number' });
  }
};

/** Signs in and returns the raw cookies plus the session id they belong to. */
const login = async () => {
  const res = await request(app).post('/api/v2/auth/login').set('Origin', ORIGIN).send({ username, password: PASSWORD });
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!);
  const at = cookies.find((c) => c.startsWith('ppe_at='))!;
  const rt = cookies.find((c) => c.startsWith('ppe_rt='))!;
  return { at, rt, sessionId: rt.slice('ppe_rt='.length).split('.')[0]! };
};

const lastActed = (sessionId: string, minutesAgo: number) =>
  sequelize.query(`UPDATE auth_sessions SET last_activity_at = NOW() - make_interval(mins => :m) WHERE id = :id`, {
    replacements: { id: sessionId, m: minutesAgo },
  });

const lastActivityOf = async (sessionId: string) => {
  const [rows] = await sequelize.query(`SELECT last_activity_at FROM auth_sessions WHERE id = :id`, { replacements: { id: sessionId } });
  return new Date((rows as Array<{ last_activity_at: string }>)[0]!.last_activity_at).getTime();
};

beforeAll(async () => {
  await prepareV2();
  username = (await fx.user('section-rep')).username;
  const row = await models.Setting.findOne({ where: { category: 'security', key: 'sessionTimeout' } });
  saved = row ? { value: row.value, updatedBy: row.updatedBy } : null;
});

afterEach(() => setTimeoutSetting('15'));

afterAll(async () => {
  await models.Setting.destroy({ where: { category: 'security', key: 'sessionTimeout' } });
  if (saved) await models.Setting.create({ category: 'security', key: 'sessionTimeout', valueType: 'number', ...saved });
  await fx.cleanup();
});

describe('idle sign-out', () => {
  it('reports the admin-set limit and records activity', async () => {
    await setTimeoutSetting('20');
    const { at, sessionId } = await login();
    await lastActed(sessionId, 5);
    const before = await lastActivityOf(sessionId);

    const res = await request(app).post('/api/v2/auth/activity').set('Origin', ORIGIN).set('Cookie', at);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ idleTimeoutMinutes: 20, idleSeconds: 0 });
    expect(await lastActivityOf(sessionId)).toBeGreaterThan(before);
  });

  it('reads the limit and time idle without counting as activity', async () => {
    await setTimeoutSetting('20');
    const { at, sessionId } = await login();
    await lastActed(sessionId, 4);
    const before = await lastActivityOf(sessionId);

    const res = await request(app).get('/api/v2/auth/activity').set('Cookie', at);
    expect(res.status).toBe(200);
    expect(res.body.data.idleTimeoutMinutes).toBe(20);
    expect(res.body.data.idleSeconds).toBeGreaterThanOrEqual(240);
    expect(res.body.data.idleSeconds).toBeLessThan(260);
    expect(await lastActivityOf(sessionId)).toBe(before);
  });

  it('falls back to 15 minutes when nothing usable is stored, and keeps numbers in range', async () => {
    const { at } = await login();
    for (const [value, expected] of [[null, 15], ['abc', 15], ['30.5', 15], ['1440', 240], ['2', 5]] as const) {
      await setTimeoutSetting(value);
      const res = await request(app).post('/api/v2/auth/activity').set('Origin', ORIGIN).set('Cookie', at);
      expect(res.body.data.idleTimeoutMinutes).toBe(expected);
    }
  });

  it('keeps a session that acted within the limit', async () => {
    const { at, sessionId } = await login();
    await lastActed(sessionId, 14);
    expect((await request(app).get('/api/v2/auth/me').set('Cookie', at)).status).toBe(200);
  });

  it('ends an idle session for every request and for refresh, applying a changed limit at once', async () => {
    const { at, rt, sessionId } = await login();
    await lastActed(sessionId, 10);
    expect((await request(app).get('/api/v2/auth/me').set('Cookie', at)).status).toBe(200);

    await setTimeoutSetting('5');
    expect((await request(app).get('/api/v2/auth/me').set('Cookie', at)).status).toBe(401);
    expect((await request(app).post('/api/v2/auth/activity').set('Origin', ORIGIN).set('Cookie', at)).status).toBe(401);
    expect((await request(app).post('/api/v2/auth/refresh').set('Origin', ORIGIN).set('Cookie', rt)).status).toBe(401);
  });

  it('revokes an idle session on first sight, so raising the limit later does not revive it', async () => {
    const { at, rt, sessionId } = await login();
    await lastActed(sessionId, 30);
    expect((await request(app).get('/api/v2/auth/me').set('Cookie', at)).status).toBe(401);

    await setTimeoutSetting('240');
    expect((await request(app).get('/api/v2/auth/me').set('Cookie', at)).status).toBe(401);
    expect((await request(app).post('/api/v2/auth/refresh').set('Origin', ORIGIN).set('Cookie', rt)).status).toBe(401);
  });

  it('does not count a token refresh as activity', async () => {
    const { rt, sessionId } = await login();
    await lastActed(sessionId, 3);
    const before = await lastActivityOf(sessionId);
    expect((await request(app).post('/api/v2/auth/refresh').set('Origin', ORIGIN).set('Cookie', rt)).status).toBe(200);
    expect(await lastActivityOf(sessionId)).toBe(before);
  });

  it('offers the limit in admin settings with the new range', async () => {
    const { CATALOG } = await import('../src/modules/settings/catalog');
    const def = CATALOG.find((c) => c.key === 'security')!.settings.find((s) => s.key === 'sessionTimeout')!;
    expect(def).toMatchObject({ default: 15, min: 5, max: 240, label: 'Sign out after inactivity' });
  });
});
