import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/core/db';
import { models } from '../src/core/db';
import { errorHandler } from '../src/core/errors';
import { FEATURES, features, invalidateFeatures, isEnabled, requireFeature } from '../src/core/features';
import { prepareV2 } from '../src/v2';
import { createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
let admin: Row;
let adminAgent: Awaited<ReturnType<typeof signIn>>;
let snapshot: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  await prepareV2();
  snapshot = (await models.Setting.findAll({ where: { category: 'features' } })).map((r) => r.get({ plain: true }));
  await models.Setting.destroy({ where: { category: 'features' } });
  invalidateFeatures();
  admin = await fx.user('admin');
  adminAgent = await signIn(admin.username);
});

afterAll(async () => {
  await models.Setting.destroy({ where: { category: 'features' } });
  if (snapshot.length) await models.Setting.bulkCreate(snapshot);
  invalidateFeatures();
  await fx.cleanup();
});

const guarded = () => {
  const app = express();
  app.get('/x', requireFeature('visitorIssues'), (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return app;
};

describe('feature switches', () => {
  it('are all off on a site that never set them', async () => {
    expect(await features()).toEqual(Object.fromEntries(Object.keys(FEATURES).map((k) => [k, false])));
    expect((await request(guarded()).get('/x')).status).toBe(404);
  });

  it('are returned with the signed-in user', async () => {
    const res = await adminAgent.get('/api/v2/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.data.features).toMatchObject({ departmentStores: false, aiAssistant: false });
  });

  it('turn on from settings and take effect at once', async () => {
    const res = await write(adminAgent, 'put', '/api/v2/settings/features').send({ visitorIssues: true });
    expect(res.status).toBe(200);
    // The API clears its own cache on save; this file holds a separate copy of the module
    invalidateFeatures();
    expect(await isEnabled('visitorIssues')).toBe(true);
    expect(await isEnabled('departmentStores')).toBe(false);
    expect((await request(guarded()).get('/x')).status).toBe(200);
    expect((await adminAgent.get('/api/v2/auth/me')).body.data.features.visitorIssues).toBe(true);

    await write(adminAgent, 'put', '/api/v2/settings/features').send({ visitorIssues: false });
    expect((await adminAgent.get('/api/v2/auth/me')).body.data.features.visitorIssues).toBe(false);
    invalidateFeatures();
    expect((await request(guarded()).get('/x')).status).toBe(404);
  });

  it('reject unknown switches', async () => {
    const res = await write(adminAgent, 'put', '/api/v2/settings/features').send({ teleport: true });
    expect(res.status).toBe(422);
  });
});
