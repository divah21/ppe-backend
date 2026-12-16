/*
 * Deterministic checks run nightly. Each returns one row per pattern found, with a stable key so a
 * pattern seen again updates its flag instead of raising a new one. Columns a rule does not need
 * may be left out.
 */

import { SUPPLIER } from '../failures/context';

export type Rule = { id: string; label: string; sql: string };

const YEAR = `NOW() - INTERVAL '12 months'`;
const QUARTER = `NOW() - INTERVAL '90 days'`;
const PERSON = (e: string) => `${e}."firstName" || ' ' || ${e}."lastName"`;
// A user by their linked employee's name, else their username
const USER = `COALESCE(ue."firstName" || ' ' || ue."lastName", u.username)`;
const USER_JOIN = `LEFT JOIN employees ue ON ue.id = u.employee_id`;
const MEDIAN_LIFE = `ROUND(CAST(percentile_cont(0.5) WITHIN GROUP (ORDER BY fr.life_used_pct) AS numeric))`;

export const RULES: Rule[] = [
  {
    id: 'premature-batch',
    label: 'Batch failing early',
    sql: `
      SELECT fr.ppe_item_id || ':' || fr.batch_number AS key,
             CASE WHEN COUNT(*) >= 5 OR COUNT(DISTINCT fr.section_id) >= 3 THEN 'high' ELSE 'medium' END AS severity,
             format('Batch %s of %s: %s early failures', fr.batch_number, p.name, COUNT(*)) AS title,
             format('%s people in %s sections had this batch fail before its expected life, at a median %s%% of life used.',
                    COUNT(DISTINCT fr.employee_id), COUNT(DISTINCT fr.section_id), ${MEDIAN_LIFE}) AS detail,
             'batch-quality' AS suggested_cause, fr.ppe_item_id, fr.batch_number,
             json_build_object('failures', COUNT(*), 'people', COUNT(DISTINCT fr.employee_id), 'sections', COUNT(DISTINCT fr.section_id),
                               'medianLifeUsedPct', ${MEDIAN_LIFE}, 'failureIds', json_agg(fr.id ORDER BY fr.reported_date DESC)) AS evidence
        FROM failure_reports fr
        JOIN ppe_items p ON p.id = fr.ppe_item_id
       WHERE fr.premature AND fr.batch_number IS NOT NULL AND fr.reported_date >= ${YEAR}
       GROUP BY fr.ppe_item_id, fr.batch_number, p.name
      HAVING COUNT(*) >= 3 AND COUNT(DISTINCT fr.employee_id) >= 2`,
  },
  {
    // Across several items or batches from one supplier, which a single batch flag would miss
    id: 'premature-supplier',
    label: 'Supplier failing early',
    sql: `
      SELECT 'supplier:' || LOWER(${SUPPLIER}) AS key,
             CASE WHEN COUNT(*) >= 10 OR COUNT(DISTINCT fr.section_id) >= 4 THEN 'high' ELSE 'medium' END AS severity,
             format('%s: %s early failures across %s items', MIN(${SUPPLIER}), COUNT(*), COUNT(DISTINCT fr.ppe_item_id)) AS title,
             format('%s people in %s sections had PPE from this supplier fail before its expected life, over %s batches, at a median %s%% of life used.',
                    COUNT(DISTINCT fr.employee_id), COUNT(DISTINCT fr.section_id), COUNT(DISTINCT fr.batch_number), ${MEDIAN_LIFE}) AS detail,
             'batch-quality' AS suggested_cause,
             json_build_object('supplier', MIN(${SUPPLIER}), 'failures', COUNT(*), 'items', COUNT(DISTINCT fr.ppe_item_id),
                               'batches', COUNT(DISTINCT fr.batch_number), 'people', COUNT(DISTINCT fr.employee_id),
                               'medianLifeUsedPct', ${MEDIAN_LIFE}, 'failureIds', json_agg(fr.id ORDER BY fr.reported_date DESC)) AS evidence
        FROM failure_reports fr
        JOIN ppe_items p ON p.id = fr.ppe_item_id
       WHERE fr.premature AND ${SUPPLIER} IS NOT NULL AND fr.reported_date >= ${YEAR}
       GROUP BY LOWER(${SUPPLIER})
      HAVING COUNT(*) >= 5 AND COUNT(DISTINCT fr.employee_id) >= 3
         AND (COUNT(DISTINCT fr.ppe_item_id) >= 2 OR COUNT(DISTINCT fr.batch_number) >= 2)`,
  },
  {
    id: 'premature-employee',
    label: 'One person failing early',
    sql: `
      WITH mine AS (
        SELECT fr.employee_id, COUNT(*) AS n, COUNT(DISTINCT fr.ppe_item_id) AS items,
               COUNT(DISTINCT COALESCE(fr.batch_number, fr.ppe_item_id::text)) AS batches,
               json_agg(fr.id ORDER BY fr.reported_date DESC) AS ids
          FROM failure_reports fr
         WHERE fr.premature AND fr.reported_date >= ${YEAR}
         GROUP BY fr.employee_id
      ), placed AS (
        SELECT m.*, e."jobTitleId" AS job_title_id FROM mine m JOIN employees e ON e.id = m.employee_id
      )
      SELECT m.employee_id::text AS key,
             CASE WHEN m.n >= 5 THEN 'high' ELSE 'medium' END AS severity,
             format('%s: %s early failures across %s items', ${PERSON('e')}, m.n, m.items) AS title,
             format('Others on the same job title average %s early failures each over the same year, so handling or care is the likelier cause.',
                    ROUND(COALESCE(peer.failures::numeric / NULLIF(peer.people, 0), 0), 1)) AS detail,
             'care-handling' AS suggested_cause, m.employee_id, e."sectionId" AS section_id, s.department_id, m.job_title_id,
             json_build_object('failures', m.n, 'items', m.items, 'batches', m.batches, 'peers', peer.people,
                               'peerAverage', ROUND(COALESCE(peer.failures::numeric / NULLIF(peer.people, 0), 0), 2), 'failureIds', m.ids) AS evidence
        FROM placed m
        JOIN employees e ON e.id = m.employee_id
        LEFT JOIN sections s ON s.id = e."sectionId"
        CROSS JOIN LATERAL (
          SELECT (SELECT COUNT(*) FROM employees x WHERE x."jobTitleId" = m.job_title_id AND x."isActive" AND x.id <> m.employee_id) AS people,
                 (SELECT COALESCE(SUM(o.n), 0) FROM placed o WHERE o.job_title_id = m.job_title_id AND o.employee_id <> m.employee_id) AS failures
        ) peer
       WHERE m.n >= 3 AND m.batches >= 2 AND COALESCE(peer.failures::numeric / NULLIF(peer.people, 0), 0) * 3 < m.n`,
  },
  {
    id: 'premature-section',
    label: 'Section failing early',
    sql: `
      SELECT fr.section_id::text AS key,
             CASE WHEN COUNT(*) >= 8 THEN 'high' ELSE 'medium' END AS severity,
             format('%s: %s early failures across %s people', s.name, COUNT(*), COUNT(DISTINCT fr.employee_id)) AS title,
             format('Spread over %s batches and %s items, so the work or conditions, or a replacement frequency too long for this section, is the likelier cause.',
                    COUNT(DISTINCT fr.batch_number), COUNT(DISTINCT fr.ppe_item_id)) AS detail,
             'workload-conditions' AS suggested_cause, fr.section_id, s.department_id,
             json_build_object('failures', COUNT(*), 'people', COUNT(DISTINCT fr.employee_id), 'batches', COUNT(DISTINCT fr.batch_number),
                               'medianLifeUsedPct', ${MEDIAN_LIFE}, 'failureIds', json_agg(fr.id ORDER BY fr.reported_date DESC)) AS evidence
        FROM failure_reports fr
        JOIN sections s ON s.id = fr.section_id
       WHERE fr.premature AND fr.reported_date >= ${YEAR}
       GROUP BY fr.section_id, s.name, s.department_id
      HAVING COUNT(*) >= 4 AND COUNT(DISTINCT fr.employee_id) >= 3 AND COUNT(DISTINCT fr.batch_number) >= 2`,
  },
  {
    id: 'premature-job-title',
    label: 'Job title failing early',
    sql: `
      SELECT fr.job_title_id::text AS key,
             CASE WHEN COUNT(*) >= 8 THEN 'high' ELSE 'medium' END AS severity,
             format('%s: %s early failures across %s people', j.name, COUNT(*), COUNT(DISTINCT fr.employee_id)) AS title,
             format('Spread over %s batches. Consider marking the job title heavy use, or a shorter replacement frequency for it.',
                    COUNT(DISTINCT fr.batch_number)) AS detail,
             'workload-conditions' AS suggested_cause, fr.job_title_id,
             json_build_object('failures', COUNT(*), 'people', COUNT(DISTINCT fr.employee_id), 'batches', COUNT(DISTINCT fr.batch_number),
                               'heavyUse', bool_or(fr.heavy_use), 'failureIds', json_agg(fr.id ORDER BY fr.reported_date DESC)) AS evidence
        FROM failure_reports fr
        JOIN job_titles j ON j.id = fr.job_title_id
       WHERE fr.premature AND fr.reported_date >= ${YEAR}
       GROUP BY fr.job_title_id, j.name
      HAVING COUNT(*) >= 4 AND COUNT(DISTINCT fr.employee_id) >= 3 AND COUNT(DISTINCT fr.batch_number) >= 2`,
  },
  {
    id: 'premature-item',
    label: 'Item failing early everywhere',
    sql: `
      SELECT fr.ppe_item_id::text AS key,
             CASE WHEN COUNT(*) FILTER (WHERE fr.premature) * 4 >= COUNT(*) * 3 THEN 'high' ELSE 'medium' END AS severity,
             format('%s fails early: %s of %s failures', p.name, COUNT(*) FILTER (WHERE fr.premature), COUNT(*)) AS title,
             format('Across %s sections and %s batches. The product may not suit the work, or its replacement frequency is too long.',
                    COUNT(DISTINCT fr.section_id), COUNT(DISTINCT fr.batch_number)) AS detail,
             'product-or-frequency' AS suggested_cause, fr.ppe_item_id,
             json_build_object('measured', COUNT(*), 'premature', COUNT(*) FILTER (WHERE fr.premature), 'sections', COUNT(DISTINCT fr.section_id),
                               'medianLifeUsedPct', ${MEDIAN_LIFE}) AS evidence
        FROM failure_reports fr
        JOIN ppe_items p ON p.id = fr.ppe_item_id
       WHERE fr.life_used_pct IS NOT NULL AND fr.reported_date >= ${YEAR}
       GROUP BY fr.ppe_item_id, p.name
      HAVING COUNT(*) >= 5 AND COUNT(*) FILTER (WHERE fr.premature) * 2 >= COUNT(*) AND COUNT(DISTINCT fr.section_id) >= 3`,
  },
  {
    id: 'lost-after-issue',
    label: 'Lost soon after issue',
    sql: `
      SELECT a.issued_by_id::text AS key,
             CASE WHEN COUNT(*) >= 5 THEN 'high' ELSE 'medium' END AS severity,
             format('%s items lost soon after %s issued them', COUNT(*), ${USER}) AS title,
             format('Reported lost within 30 days of issue, across %s people in 90 days.', COUNT(DISTINCT fr.employee_id)) AS detail,
             'possible-misuse' AS suggested_cause, a.issued_by_id AS user_id,
             json_build_object('lost', COUNT(*), 'people', COUNT(DISTINCT fr.employee_id), 'failureIds', json_agg(fr.id ORDER BY fr.reported_date DESC)) AS evidence
        FROM failure_reports fr
        JOIN allocations a ON a.id = fr.allocation_id
        JOIN users u ON u.id = a.issued_by_id
        ${USER_JOIN}
       WHERE fr.failure_type::text = 'lost' AND fr.reported_date >= ${QUARTER}
         AND CAST(fr.reported_date AS date) - CAST(a.issue_date AS date) <= 30
       GROUP BY a.issued_by_id, u.username, ue."firstName", ue."lastName"
      HAVING COUNT(*) >= 3`,
  },
  {
    id: 'early-reissue',
    label: 'Issued before due',
    sql: `
      SELECT a.issued_by_id::text AS key,
             CASE WHEN COUNT(*) >= 6 THEN 'high' ELSE 'medium' END AS severity,
             format('%s issued %s items before they were due', ${USER}, COUNT(*)) AS title,
             format('To %s people whose earlier issue of the same item had at least a month left, with no failure report.', COUNT(DISTINCT a.employee_id)) AS detail,
             'favour-pattern' AS suggested_cause, a.issued_by_id AS user_id,
             json_build_object('issues', COUNT(*), 'people', COUNT(DISTINCT a.employee_id), 'allocationIds', json_agg(a.id ORDER BY a.issue_date DESC)) AS evidence
        FROM allocations a
        JOIN users u ON u.id = a.issued_by_id
        ${USER_JOIN}
       WHERE a.issue_date >= ${QUARTER} AND a.employee_id IS NOT NULL AND a.visitor_id IS NULL AND a.failure_report_id IS NULL
         AND EXISTS (
           SELECT 1 FROM allocations b
            WHERE b.employee_id = a.employee_id AND b.ppe_item_id = a.ppe_item_id AND b.id <> a.id
              AND b.status IN ('active', 'replaced')
              AND b.issue_date < a.issue_date AND b.next_renewal_date > a.issue_date + INTERVAL '30 days'
              AND NOT EXISTS (SELECT 1 FROM failure_reports f WHERE f.allocation_id = b.id))
       GROUP BY a.issued_by_id, u.username, ue."firstName", ue."lastName"
      HAVING COUNT(*) >= 3`,
  },
  {
    id: 'self-request',
    label: 'Own request',
    sql: `
      SELECT r.id::text AS key,
             CASE WHEN own.acted THEN 'high' ELSE 'low' END AS severity,
             format('%s %s a request for their own PPE', ${PERSON('e')}, CASE WHEN own.acted THEN 'approved or issued' ELSE 'raised' END) AS title,
             CASE WHEN own.acted THEN 'The person receiving the PPE acted on their own request.'
                  ELSE 'Raised by the person receiving it; an independent approver still has to approve it.' END AS detail,
             'self-dealing' AS suggested_cause, r.employee_id, own.user_id, r.section_id, r.department_id,
             json_build_object('requestId', r.id, 'status', r.status) AS evidence
        FROM requests r
        JOIN employees e ON e.id = r.employee_id
        JOIN LATERAL (
          SELECT (array_agg(u.id))[1] AS user_id,
                 bool_or(u.id = r.requested_by_id) AS raised,
                 bool_or(u.id IN (r.section_rep_approver_id, r.dept_rep_approver_id, r.hod_approver_id, r.stores_approver_id, r.fulfilled_by_user_id)) AS acted
            FROM users u WHERE u.employee_id = r.employee_id
        ) own ON own.raised OR own.acted
       WHERE r.created_at >= ${QUARTER}`,
  },
  {
    id: 'self-issue',
    label: 'Issued to themselves',
    sql: `
      SELECT a.id::text AS key, 'high' AS severity,
             format('%s issued %s to themselves', ${PERSON('e')}, p.name) AS title,
             'Issued from department stock with no request, by the person receiving it.' AS detail,
             'self-dealing' AS suggested_cause, a.employee_id, a.issued_by_id AS user_id, a.ppe_item_id, a.section_id, a.department_id,
             json_build_object('allocationId', a.id, 'quantity', a.quantity) AS evidence
        FROM allocations a
        JOIN users u ON u.id = a.issued_by_id AND u.employee_id = a.employee_id
        JOIN employees e ON e.id = a.employee_id
        JOIN ppe_items p ON p.id = a.ppe_item_id
       WHERE a.request_id IS NULL AND a.issue_date >= ${QUARTER}`,
  },
  {
    id: 'issued-after-exit',
    label: 'Issued after exit',
    sql: `
      SELECT a.id::text AS key, 'high' AS severity,
             format('%s issued to %s after they left', p.name, ${PERSON('e')}) AS title,
             format('Issued on %s; left on %s.', CAST(a.issue_date AS date), e."exitDate") AS detail,
             'exited-employee' AS suggested_cause, a.employee_id, a.issued_by_id AS user_id, a.ppe_item_id, a.section_id, a.department_id,
             json_build_object('allocationId', a.id, 'quantity', a.quantity) AS evidence
        FROM allocations a
        JOIN employees e ON e.id = a.employee_id
        JOIN ppe_items p ON p.id = a.ppe_item_id
       WHERE e."exitDate" IS NOT NULL AND CAST(a.issue_date AS date) > e."exitDate" AND a.issue_date >= ${YEAR}`,
  },
  {
    id: 'visitor-unreturned',
    label: 'Visitor PPE not returned',
    sql: `
      SELECT a.department_id::text AS key,
             CASE WHEN COUNT(*) >= 10 THEN 'medium' ELSE 'low' END AS severity,
             format('%s: %s visitor PPE issues not returned', d.name, COUNT(*)) AS title,
             'Issued to visitors more than a week ago and still out.' AS detail,
             'visitor-unreturned' AS suggested_cause, a.department_id,
             json_build_object('issues', COUNT(*), 'quantity', SUM(a.quantity), 'allocationIds', json_agg(a.id ORDER BY a.issue_date DESC)) AS evidence
        FROM allocations a
        JOIN departments d ON d.id = a.department_id
        JOIN ppe_items p ON p.id = a.ppe_item_id
       -- Items replaced monthly or more often are consumables, not expected back
       WHERE a.visitor_id IS NOT NULL AND a.status = 'active' AND a.issue_date < NOW() - INTERVAL '7 days'
         AND COALESCE(p.replacement_frequency, 12) > 1
       GROUP BY a.department_id, d.name
      HAVING COUNT(*) >= 3`,
  },
];
