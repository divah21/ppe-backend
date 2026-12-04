import cookieParser from 'cookie-parser';
import { Router } from 'express';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { ensureIndexes } from '../database/indexes';
import { configError } from './core/config';
import { errorHandler, notFoundHandler } from './core/errors';
import { sequelize } from './core/db';
import { logger } from './core/logger';
import { scheduleAnomalyRules } from './modules/anomalies/engine';
import { scheduleAlerts } from './modules/notifications/alerts';
import { ensureFailureContext } from './modules/failures/context';
import { failInterruptedReports } from './modules/ai/service';
import { ensureEmployeeLifecycle, ensureEnumLabels, ensureFailureLink, ensureDepartmentStores, ensureFlexibleIssue, ensureVisitors, ensureNotifications, ensureEmailMutes, ensureFailureAnalysis, ensureAnomalies, ensureAi, ensureReporting, ensureMcpTokens, ensureStockLedger, ensureTransferSchema, ensureMoveRequests } from './core/schema';
import type { V2Module } from './core/module';
import { ensurePasswordTokenTable, purgeStalePasswordTokens } from './core/password-tokens';
import { ensureSessionTable, purgeStaleSessions } from './core/sessions';
import { ensureMfaTables } from './modules/auth/mfa';
import { skipOwnStagesBackfill } from './modules/requests/service';

// Cross-site requests never reach this router: the app-level CORS allowlist rejects any
// Origin it does not know (403), and the session cookies are SameSite=Lax.

const loadModules = (): V2Module[] => {
  const dir = path.join(__dirname, 'modules');
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const mod: V2Module = require(path.join(dir, entry.name)).default;
      if (!mod?.router || !mod.path?.startsWith('/')) throw new Error(`src/modules/${entry.name} has no default V2Module`);
      return mod;
    })
    .sort((a, b) => b.path.length - a.path.length);
};

export const createV2Router = () => {
  const router = Router();
  if (configError) {
    router.use((_req, res) => {
      res.status(503).json({ error: { code: 'UNAVAILABLE', message: 'This service is not configured yet' } });
    });
    return router;
  }
  router.use(cookieParser());
  // Readiness, not just liveness: the deploy check must fail when Postgres is down
  router.get('/health', async (_req, res) => {
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000).unref());
    try {
      await Promise.race([sequelize.authenticate(), timeout]);
      res.json({ data: { status: 'ok' } });
    } catch (err) {
      logger.error({ err }, 'v2 health check failed');
      res.status(503).json({ error: { code: 'UNAVAILABLE', message: 'Database unavailable' } });
    }
  });
  for (const mod of loadModules()) router.use(mod.path, mod.router);
  router.use(notFoundHandler);
  router.use(errorHandler);
  return router;
};

/** Schema the v2 API needs before it serves traffic. */
export const prepareV2 = async () => {
  // v1 records transfers too, so this runs even when v2 itself is not configured
  await ensureTransferSchema();
  await ensureEnumLabels();
  await ensureStockLedger();
  await ensureEmployeeLifecycle();
  await ensureFailureLink();
  await ensureFlexibleIssue();
  await ensureDepartmentStores();
  await ensureVisitors();
  await ensureNotifications();
  await ensureEmailMutes();
  await ensureMoveRequests();
  await ensureFailureAnalysis();
  await ensureFailureContext();
  await ensureAnomalies();
  await ensureAi();
  await ensureReporting();
  await ensureMcpTokens();
  // The v1 sign-in reads these too
  await ensureMfaTables();
  if (configError) return;
  await ensureSessionTable();
  await ensurePasswordTokenTable();
  await ensureIndexes(sequelize);
  await purgeStaleSessions();
  await purgeStalePasswordTokens();
};

/** Periodic upkeep for the long-running server (the API is a single PM2 fork). */
export const startV2Maintenance = () => {
  if (configError) return;
  // Requests already waiting on their own approver when the no-self-approval rule shipped
  skipOwnStagesBackfill().then(
    (n) => n && logger.info({ checked: n }, 'Checked open requests for own-request stages'),
    (err) => logger.error({ err }, 'own-request backfill failed')
  );
  setInterval(
    () =>
      Promise.all([purgeStaleSessions(), purgeStalePasswordTokens()]).catch((err) => logger.error({ err }, 'auth purge failed')),
    6 * 60 * 60 * 1000
  ).unref();
  scheduleAnomalyRules();
  scheduleAlerts();
  failInterruptedReports().catch((err) => logger.error({ err }, 'AI report recovery failed'));
};
