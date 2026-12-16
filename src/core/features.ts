import type { RequestHandler } from 'express';
import { QueryTypes } from 'sequelize';
import { sequelize } from './db';
import { notFoundHandler } from './errors';

/*
 * Per-site feature switches, stored in settings under the "features" category and edited in
 * Admin > Settings (v2 only; the classic settings route does not accept the category). Every
 * switch defaults to off, so a site keeps today's behaviour until an admin turns a feature on
 * there; a deploy never changes them. Read with a short cache, which a settings save clears.
 */
// Keep the web copy (ppe-system lib/v2/session.ts FEATURE_KEYS) in step with these keys
export const FEATURES = {
  departmentStores: {
    label: 'Department stores',
    description: 'Departments hold their own PPE stock, request it in bulk from Stores and issue it to their people',
  },
  visitorIssues: {
    label: 'Visitor PPE',
    description: 'Departments issue PPE to visitors from their own stock, or send the request straight to Stores',
  },
  flexibleIssue: {
    label: 'Flexible issue',
    description: 'Stores can issue another size or an alternative item when the requested one is out of stock',
  },
  inAppNotifications: {
    label: 'In-app notifications',
    description: 'Show a notification bell with requests and alerts for each person',
  },
  anomalyReview: {
    label: 'Anomaly review',
    description: 'Check PPE records every night for unusual patterns, such as batches failing early or PPE issued before it is due, for SHEQ to review',
  },
  aiAssistant: {
    label: 'Abi, the PPE assistant',
    description: 'People you choose can ask Abi questions about PPE and draft reports, each within their own access. Runs on free AI models.',
  },
  sheqSeesSpend: {
    label: 'SHEQ sees spend',
    description: 'SHEQ can see PPE spend, stock value and the cost forecast',
  },
} as const;

export type Feature = keyof typeof FEATURES;
export type FeatureSet = Record<Feature, boolean>;

const CACHE_MS = 30_000;
let cache: { at: number; value: Promise<FeatureSet> } | null = null;

const load = async (): Promise<FeatureSet> => {
  const rows = await sequelize.query<{ key: string; value: string | null }>(
    `SELECT key, value FROM settings WHERE category = 'features'`,
    { type: QueryTypes.SELECT }
  );
  const on = new Set(rows.filter((r) => r.value === 'true').map((r) => r.key));
  return Object.fromEntries(Object.keys(FEATURES).map((k) => [k, on.has(k)])) as FeatureSet;
};

/** The switches as they stand, read at most every 30 seconds. */
export const features = (): Promise<FeatureSet> => {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    const value = load();
    cache = { at: Date.now(), value };
    // A failed read is not cached
    value.catch(() => {
      if (cache?.value === value) cache = null;
    });
  }
  return cache.value;
};

export const isEnabled = async (feature: Feature) => (await features())[feature];

/** Clears the cache, after the switches are saved. */
export const invalidateFeatures = () => {
  cache = null;
};

/** Route guard: a switched-off feature answers exactly as a route that does not exist. */
export const requireFeature =
  (feature: Feature): RequestHandler =>
  (req, res, next) => {
    isEnabled(feature).then((on) => (on ? next() : notFoundHandler(req, res, next)), next);
  };
