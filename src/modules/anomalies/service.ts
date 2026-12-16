import { QueryTypes, type Transaction } from 'sequelize';
import { inTransaction, sequelize } from '../../core/db';
import { conflict, notFound } from '../../core/errors';
import { likeTerm, pageWindow } from '../../core/http';
import { quarantineBatch } from '../stock/service';
import { RULES } from './rules';
import type { AnomalyListQuery, DecisionInput } from './schemas';

type Row = Record<string, unknown> & { total?: string };

const SELECT = `
  SELECT f.*, COUNT(*) OVER () AS total,
         e."firstName" || ' ' || e."lastName" AS employee_name, e."worksNumber" AS works_number,
         COALESCE(ue."firstName" || ' ' || ue."lastName", u.username) AS username, p.name AS item_name, s.name AS section_name, d.name AS department_name, j.name AS job_title_name,
         COALESCE(de."firstName" || ' ' || de."lastName", decider.username) AS decided_by
    FROM anomaly_flags f
    LEFT JOIN employees e ON e.id = f.employee_id
    LEFT JOIN users u ON u.id = f.user_id
    LEFT JOIN employees ue ON ue.id = u.employee_id
    LEFT JOIN ppe_items p ON p.id = f.ppe_item_id
    LEFT JOIN sections s ON s.id = f.section_id
    LEFT JOIN departments d ON d.id = COALESCE(f.department_id, s.department_id)
    LEFT JOIN job_titles j ON j.id = f.job_title_id
    LEFT JOIN users decider ON decider.id = f.decided_by_id
    LEFT JOIN employees de ON de.id = decider.employee_id`;

const RULE_LABELS = Object.fromEntries(RULES.map((r) => [r.id, r.label]));
const SEVERITY_ORDER = `CASE f.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`;

const ref = (id: unknown, name: unknown) => (id ? { id: id as string, name: (name as string | null) ?? null } : null);

const toFlag = (r: Row) => ({
  id: r.id as string,
  rule: r.rule as string,
  ruleLabel: RULE_LABELS[r.rule as string] ?? (r.rule as string),
  severity: r.severity as string,
  title: r.title as string,
  detail: (r.detail as string | null) ?? null,
  suggestedCause: (r.suggested_cause as string | null) ?? null,
  evidence: r.evidence as Record<string, unknown>,
  employee: r.employee_id ? { id: r.employee_id as string, name: r.employee_name as string, worksNumber: (r.works_number as string | null) ?? null } : null,
  user: ref(r.user_id, r.username),
  ppeItem: ref(r.ppe_item_id, r.item_name),
  section: ref(r.section_id, r.section_name),
  department: ref(r.department_id, r.department_name),
  jobTitle: ref(r.job_title_id, r.job_title_name),
  batchNumber: (r.batch_number as string | null) ?? null,
  status: r.status as string,
  decision: (r.decision as string | null) ?? null,
  decisionNote: (r.decision_note as string | null) ?? null,
  decidedBy: (r.decided_by as string | null) ?? null,
  decidedAt: r.decided_at ?? null,
  firstSeenAt: r.first_seen_at,
  lastSeenAt: r.last_seen_at,
});

export const listAnomalies = async (q: AnomalyListQuery) => {
  const { limit, offset } = pageWindow(q);
  const order = q.sort === 'severity' ? `${SEVERITY_ORDER} ${q.order}, f.last_seen_at DESC` : `f.last_seen_at ${q.order}`;
  const rows = await sequelize.query<Row>(
    `${SELECT}
      WHERE (CAST(:status AS text) IS NULL OR f.status = :status)
        AND (CAST(:rule AS text) IS NULL OR f.rule = :rule)
        AND (CAST(:severity AS text) IS NULL OR f.severity = :severity)
        AND (CAST(:q AS text) IS NULL OR f.title ILIKE :q)
      ORDER BY ${order}
      LIMIT :limit OFFSET :offset`,
    {
      replacements: { status: q.status ?? null, rule: q.rule ?? null, severity: q.severity ?? null, q: q.q ? likeTerm(q.q) : null, limit, offset },
      type: QueryTypes.SELECT,
    },
  );
  return { rows: rows.map(toFlag), count: Number(rows[0]?.total ?? 0) };
};

/** Open flags by rule and severity, for the page header */
export const anomalySummary = async () => {
  const rows = await sequelize.query<{ rule: string; severity: string; n: string }>(
    `SELECT rule, severity, COUNT(*) AS n FROM anomaly_flags WHERE status = 'open' GROUP BY rule, severity`,
    { type: QueryTypes.SELECT },
  );
  const bySeverity = { high: 0, medium: 0, low: 0 } as Record<string, number>;
  const byRule: Record<string, number> = {};
  for (const r of rows) {
    bySeverity[r.severity] = (bySeverity[r.severity] ?? 0) + Number(r.n);
    byRule[r.rule] = (byRule[r.rule] ?? 0) + Number(r.n);
  }
  return {
    open: Object.values(bySeverity).reduce((a, b) => a + b, 0),
    bySeverity,
    rules: RULES.map((r) => ({ id: r.id, label: r.label, open: byRule[r.id] ?? 0 })),
  };
};

const findFlag = async (id: string, transaction?: Transaction) => {
  const [row] = await sequelize.query<Row>(`${SELECT} WHERE f.id = :id`, { replacements: { id }, type: QueryTypes.SELECT, transaction });
  if (!row) throw notFound('Anomaly');
  return row;
};

export const getAnomaly = async (id: string) => toFlag(await findFlag(id));

/** Records SHEQ's decision. Quarantining a batch stops every stock line of it at once. */
export const decideAnomaly = (id: string, userId: string, input: DecisionInput) =>
  inTransaction(async (t) => {
    const flag = await findFlag(id, t);
    if (flag.status !== 'open') throw conflict('This flag has already been decided; reopen it first');
    let quarantined = 0;
    if (input.decision === 'quarantine-batch') {
      if (!flag.batch_number || !flag.ppe_item_id) throw conflict('This flag is not about one batch, so there is nothing to quarantine');
      quarantined = await quarantineBatch(flag.ppe_item_id as string, flag.batch_number as string, `Anomaly review: ${input.note}`, t);
    }
    await sequelize.query(
      `UPDATE anomaly_flags SET status = :status, decision = :decision, decision_note = :note, decided_by_id = :userId, decided_at = NOW() WHERE id = :id`,
      {
        replacements: { id, userId, status: input.decision === 'no-action' ? 'dismissed' : 'actioned', decision: input.decision, note: input.note },
        transaction: t,
      },
    );
    return { ...toFlag(await findFlag(id, t)), quarantinedLines: quarantined };
  });

export const reopenAnomaly = async (id: string) => {
  const flag = await findFlag(id);
  if (flag.status === 'open') throw conflict('This flag is already open');
  await sequelize.query(
    `UPDATE anomaly_flags SET status = 'open', decision = NULL, decision_note = NULL, decided_by_id = NULL, decided_at = NULL WHERE id = :id`,
    { replacements: { id } },
  );
  return getAnomaly(id);
};
