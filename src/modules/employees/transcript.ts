import { QueryTypes } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { localDay } from '../../core/dates';
import { sequelize } from '../../core/db';
import { requestNumber } from '../requests/service';
import { HELD_STATUSES } from '../allocations/rules';
import { findReadable, toEmployee } from './service';

type IssueRow = {
  id: string;
  issue_date: Date | null;
  created_at: Date;
  item_name: string;
  item_code: string | null;
  size: string | null;
  quantity: number;
  unit_cost: string | null;
  total_cost: string | null;
  allocation_type: string | null;
  status: string;
  next_renewal_date: Date | null;
  notes: string | null;
  request_id: string | null;
  request_type: string | null;
  line_reason: string | null;
  failure_type: string | null;
  issued_by: string | null;
  approved_by: string | null;
  store: string | null;
};

type EventRow = { kind: 'move' | 'exit' | 'rehire'; at: Date; detail: string | null; reason: string | null };

const day = (d: Date | null) => (d ? localDay(d) : null);

/**
 * Why it was issued, in order of what says most: the failure it replaced, the reason on the
 * request line, then the request or allocation type.
 */
const REASON = `COALESCE('Failure: ' || fr.failure_type, ri.reason, r.request_type::text, a.allocation_type::text)`;

/**
 * An employee's full PPE history since joining, oldest first, with moves, exits and rehires as
 * dated markers. The same for people who have left: nothing here depends on being active.
 */
export const employeeTranscript = async (auth: AuthContext, id: string) => {
  const employee = toEmployee(await findReadable(auth, id), auth);
  const [issues, events] = await Promise.all([
    sequelize.query<IssueRow>(
      `SELECT a.id, a.issue_date, a.created_at, p.name AS item_name, p.item_code, a.size, a.quantity, a.unit_cost, a.total_cost,
              a.allocation_type, a.status, a.next_renewal_date, a.notes, r.id AS request_id, r.request_type,
              ${REASON} AS line_reason, fr.failure_type, iu.username AS issued_by,
              -- The last person who approved it before stores issued it
              COALESCE(su.username, hu.username, sru.username) AS approved_by,
              -- A department store by name; Main Stores by the line's own location label
              COALESCE(dl.name, s.location) AS store
         FROM allocations a
         JOIN ppe_items p ON p.id = a.ppe_item_id
         LEFT JOIN request_items ri ON ri.id = a.request_item_id
         LEFT JOIN requests r ON r.id = COALESCE(a.request_id, ri.request_id)
         LEFT JOIN failure_reports fr ON fr.id = a.failure_report_id
         LEFT JOIN users iu ON iu.id = a.issued_by_id
         LEFT JOIN users su ON su.id = r.stores_approver_id
         LEFT JOIN users hu ON hu.id = r.hod_approver_id
         LEFT JOIN users sru ON sru.id = r.section_rep_approver_id
         LEFT JOIN stocks s ON s.id = a.stock_id
         LEFT JOIN department_stocks ds ON ds.id = a.department_stock_id
         LEFT JOIN stock_locations dl ON dl.id = ds.location_id
        WHERE a.employee_id = :id
        ORDER BY COALESCE(a.issue_date, a.created_at), a.created_at`,
      { replacements: { id }, type: QueryTypes.SELECT }
    ),
    sequelize.query<EventRow>(
      `SELECT 'move' AS kind, t.changed_at AS at,
              concat_ws(' → ',
                NULLIF(concat_ws(', ', fs.name, fj.name), ''),
                NULLIF(concat_ws(', ', ts.name, tj.name), '')) AS detail, NULL AS reason
         FROM employee_transfers t
         LEFT JOIN sections fs ON fs.id = t.from_section_id
         LEFT JOIN sections ts ON ts.id = t.to_section_id
         LEFT JOIN job_titles fj ON fj.id = t.from_job_title_id
         LEFT JOIN job_titles tj ON tj.id = t.to_job_title_id
        WHERE t.employee_id = :id
       UNION ALL
       -- Exits are dated by the last working day entered, not by when they were recorded
       SELECT CASE WHEN l.action = 'EMPLOYEE_EXIT' THEN 'exit' ELSE 'rehire' END,
              CASE WHEN l.meta->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN (l.meta->>'date')::date::timestamptz ELSE l.created_at END,
              l.meta->>'note', l.meta->>'reason'
         FROM audit_logs l
        WHERE l.entity_type = 'Employee' AND l.entity_id = :id AND l.action IN ('EMPLOYEE_EXIT', 'EMPLOYEE_REHIRE')
       UNION ALL
       -- Left without an exit record (v1, or an HR file that added them as terminated)
       SELECT 'exit', e."exitDate"::timestamptz, e."exitNote", e."exitReason"
         FROM employees e
        WHERE e.id = :id AND e."employmentStatus" = 'EXITED' AND e."exitDate" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.entity_type = 'Employee' AND l.entity_id = :id AND l.action = 'EMPLOYEE_EXIT')
        ORDER BY at`,
      { replacements: { id }, type: QueryTypes.SELECT }
    ),
  ]);

  const lines = issues.map((r) => ({
    id: r.id,
    issueDate: day(r.issue_date ?? r.created_at),
    item: { name: r.item_name, itemCode: r.item_code },
    size: r.size,
    quantity: Number(r.quantity),
    unitCost: r.unit_cost === null ? null : Number(r.unit_cost),
    totalCost: r.total_cost === null ? null : Number(r.total_cost),
    reason: r.line_reason,
    request: r.request_id ? { id: r.request_id, number: requestNumber(r.request_id), type: r.request_type } : null,
    approvedBy: r.approved_by,
    issuedBy: r.issued_by,
    store: r.store,
    renewalDue: day(r.next_renewal_date),
    status: r.status,
    notes: r.notes,
  }));
  const cost = lines.reduce((n, l) => n + (l.totalCost ?? 0), 0);
  return {
    employee,
    summary: {
      firstIssue: lines[0]?.issueDate ?? null,
      lines: lines.length,
      units: lines.reduce((n, l) => n + l.quantity, 0),
      totalCost: Math.round(cost * 100) / 100,
      held: lines.filter((l) => HELD_STATUSES.includes(l.status)).length,
    },
    lines,
    // Moves carry the from → to text; exits the reason and note
    events: events.map((e) => ({ kind: e.kind, date: day(e.at), detail: e.detail, reason: e.reason })),
  };
};
export type Transcript = Awaited<ReturnType<typeof employeeTranscript>>;
