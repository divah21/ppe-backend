import cron from 'node-cron';
import { QueryTypes } from 'sequelize';
import { APP_TIME_ZONE } from '../../core/dates';
import { sequelize } from '../../core/db';
import { isEnabled } from '../../core/features';
import { logger } from '../../core/logger';
import { notify, userIdsWithRole } from '../notifications/store';
import { RULES, type Rule } from './rules';

const RANK = (t: string) => `CASE ${t}.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`;

// A pattern seen again refreshes its flag; what SHEQ decided about it stays
const upsert = (rule: Rule) => `
  INSERT INTO anomaly_flags (rule, fingerprint, severity, title, detail, suggested_cause, evidence,
                             employee_id, user_id, ppe_item_id, section_id, department_id, job_title_id, batch_number)
  SELECT :rule, :rule || ':' || (j->>'key'), j->>'severity', left(j->>'title', 300), j->>'detail', j->>'suggested_cause',
         COALESCE(j->'evidence', '{}'::jsonb),
         CAST(j->>'employee_id' AS uuid), CAST(j->>'user_id' AS uuid), CAST(j->>'ppe_item_id' AS uuid),
         CAST(j->>'section_id' AS uuid), CAST(j->>'department_id' AS uuid), CAST(j->>'job_title_id' AS uuid), j->>'batch_number'
    FROM (SELECT to_jsonb(found) AS j FROM (${rule.sql}) found) rows
  ON CONFLICT (fingerprint) DO UPDATE
     SET severity = EXCLUDED.severity, title = EXCLUDED.title, detail = EXCLUDED.detail,
         evidence = EXCLUDED.evidence, last_seen_at = NOW(),
         -- A dismissed pattern that has grown worse comes back for review
         status = CASE WHEN anomaly_flags.status = 'dismissed' AND ${RANK('EXCLUDED')} > ${RANK('anomaly_flags')} THEN 'open' ELSE anomaly_flags.status END
  RETURNING (xmax = 0) AS created`;

export type RunResult = { rule: string; found: number; created: number; error?: string };

/** Runs every rule; a rule that fails is logged and skipped so the rest still run. */
export const runAnomalyRules = async (): Promise<RunResult[]> => {
  const results: RunResult[] = [];
  for (const rule of RULES) {
    try {
      const rows = await sequelize.query<{ created: boolean }>(upsert(rule), { replacements: { rule: rule.id }, type: QueryTypes.SELECT });
      results.push({ rule: rule.id, found: rows.length, created: rows.filter((r) => r.created).length });
    } catch (err) {
      logger.error({ err, rule: rule.id }, 'Anomaly rule failed');
      results.push({ rule: rule.id, found: 0, created: 0, error: (err as Error).message });
    }
  }
  const created = results.reduce((n, r) => n + r.created, 0);
  if (created > 0) {
    await notify(await userIdsWithRole(['sheq', 'admin']), {
      type: 'anomaly',
      title: created === 1 ? '1 new pattern to review' : `${created} new patterns to review`,
      body: 'The nightly check found PPE records worth a look.',
      link: '/v2/anomalies?status=open',
      entityType: 'anomaly',
    });
  }
  return results;
};

/** Runs the rules at 02:00 site time, on sites that use anomaly review. */
export const scheduleAnomalyRules = () => {
  const run = async () => {
    try {
      if (!(await isEnabled('anomalyReview'))) return;
      const results = await runAnomalyRules();
      logger.info({ results }, 'Anomaly rules ran');
    } catch (err) {
      logger.error({ err }, 'Anomaly run failed');
    }
  };
  cron.schedule('0 2 * * *', run, { timezone: APP_TIME_ZONE });
};
