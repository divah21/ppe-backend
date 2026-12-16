import { DATE_FMT, MONEY_FMT, type Sheet } from '../reports/xlsx';
import type { Transcript } from './transcript';

const STATUS: Record<string, string> = {
  active: 'Active',
  expired: 'Expired',
  replaced: 'Replaced',
  returned: 'Returned',
  'not-required': 'Not required',
  'closed-on-exit': 'Closed on exit',
};

const REASON: Record<string, string> = {
  resigned: 'Resigned',
  dismissed: 'Dismissed',
  'contract-ended': 'Contract ended',
  retired: 'Retired',
  deceased: 'Deceased',
  'transferred-out': 'Transferred to another site',
  other: 'Other',
};
const exitText = (reason: string | null, note: string | null) =>
  reason ? ` (${REASON[reason] ?? reason}${note ? `: ${note}` : ''})` : '';

const date = (d: string | null) => (d ? new Date(`${d}T00:00:00`) : null);

/** The transcript as one sheet, for Excel and PDF; moves and exits are rows between the issues. */
export const transcriptSheet = ({ employee, summary, lines, events }: Transcript): Sheet => {
  const issues = lines.map((l) => ({
    sort: l.issueDate ?? '',
    row: {
      date: date(l.issueDate),
      item: l.item.name,
      size: l.size,
      quantity: l.quantity,
      cost: l.totalCost,
      reason: l.reason,
      request: l.request?.number ?? null,
      approvedBy: l.approvedBy,
      issuedBy: l.issuedBy,
      store: l.store,
      due: date(l.renewalDue),
      status: STATUS[l.status] ?? l.status,
    },
  }));
  const markers = events.map((e) => ({
    sort: e.date ?? '',
    row: {
      date: date(e.date),
      item: e.kind === 'move' ? `Moved: ${e.detail ?? ''}` : e.kind === 'exit' ? `Left the company${exitText(e.reason, e.detail)}` : 'Rejoined',
      size: null, quantity: null, cost: null, reason: null, request: null, approvedBy: null, issuedBy: null, store: null, due: null, status: null,
    },
  }));
  const rows = [...issues, ...markers].sort((a, b) => a.sort.localeCompare(b.sort)).map((r) => r.row);
  return {
    name: 'PPE transcript',
    title: `PPE transcript: ${employee.fullName} (${employee.worksNumber})`,
    infoLines: [
      [employee.department?.name, employee.section?.name, employee.jobTitle?.name].filter(Boolean).join(' · '),
      `Status: ${employee.employmentStatus === 'EXITED' ? `Left${employee.exit?.date ? ` on ${employee.exit.date}` : ''}` : employee.employmentStatus.toLowerCase()}`,
      `${summary.lines} issues, ${summary.units} items, ${summary.totalCost.toFixed(2)} USD${summary.firstIssue ? ` since ${summary.firstIssue}` : ''}`,
    ],
    columns: [
      { header: 'Date', key: 'date', width: 11, numFmt: DATE_FMT },
      { header: 'Item', key: 'item', width: 30 },
      { header: 'Size', key: 'size', width: 7 },
      { header: 'Qty', key: 'quantity', width: 5, align: 'right' },
      { header: 'Cost (USD)', key: 'cost', width: 10, align: 'right', numFmt: MONEY_FMT },
      { header: 'Reason', key: 'reason', width: 18 },
      { header: 'Request', key: 'request', width: 13 },
      { header: 'Approved by', key: 'approvedBy', width: 13 },
      { header: 'Issued by', key: 'issuedBy', width: 13 },
      { header: 'Store', key: 'store', width: 12 },
      { header: 'Renewal due', key: 'due', width: 11, numFmt: DATE_FMT },
      { header: 'Status', key: 'status', width: 12 },
    ],
    rows,
    totalLabel: `Total: ${summary.lines} issues, ${summary.totalCost.toFixed(2)} USD`,
  };
};
