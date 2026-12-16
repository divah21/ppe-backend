import { formatCount, formatPct, longDate } from '../../../core/report';
import type { Block, Section } from '../../../core/report';
import { compliance } from '../../allocations/insights';
import { complianceQuery, renewalsQuery } from '../../allocations/schemas';
import { renewalsDue } from '../../allocations/service';
import type { BriefingBuilder } from './types';

const LEVELS = [
  { key: 'full', label: 'Fully compliant' },
  { key: 'partial', label: 'Partly compliant' },
  { key: 'none', label: 'Holds none' },
  { key: 'noMatrix', label: 'No matrix' },
] as const;

export const complianceBriefing: BriefingBuilder = async (auth, { from, to }) => {
  const [snapshot, renewals] = await Promise.all([
    compliance(auth, complianceQuery.parse({ pageSize: 15 })),
    renewalsDue(auth, renewalsQuery.parse({ days: 30, includeOverdue: 'true', pageSize: 15 })),
  ]);
  const s = snapshot.summary;
  const employees = snapshot.count;
  const rated = employees - s.noMatrix;
  const behind = s.partial + s.none;
  const average = s.averageRate === null ? null : `${s.averageRate}%`;
  const behindRows = snapshot.rows.filter((r) => r.level === 'partial' || r.level === 'none');
  const r = renewals.summary;
  const dueLater = Math.max(r.items - r.overdue - r.dueIn7Days, 0);
  const snapshotNote = `Compliance as it stands on the day the report was run; the period ${longDate(from)} to ${longDate(to)} does not change it`;

  const levelBlocks: Block[] = employees
    ? [
        {
          kind: 'chart',
          chart: { kind: 'donut', title: 'Employees by compliance level', unit: 'employees', categories: LEVELS.map((l) => l.label), series: [{ name: 'Employees', values: LEVELS.map((l) => s[l.key]) }] },
        },
        {
          kind: 'table',
          columns: [{ header: 'Level', width: 2 }, { header: 'Employees', align: 'right' }, { header: 'Share', align: 'right' }],
          rows: LEVELS.map((l) => [l.label, formatCount(s[l.key]), formatPct(s[l.key], employees)]),
          total: ['Total', formatCount(employees), '100%'],
          source: snapshotNote,
        },
      ]
    : [{ kind: 'paragraph', text: 'No active employees are in scope.' }];

  const behindBlocks: Block[] = behindRows.length
    ? [
        {
          kind: 'table',
          columns: [{ header: 'Employee', width: 2 }, { header: 'Works no.', width: 1.2 }, { header: 'Section', width: 1.6 }, { header: 'Job title', width: 1.6 }, { header: 'Required', align: 'right' }, { header: 'Missing', align: 'right' }, { header: 'Expired', align: 'right' }, { header: 'Rate', align: 'right' }],
          rows: behindRows.map((e) => [e.employee.name, e.employee.worksNumber, e.employee.section.name, e.employee.jobTitle ?? '', formatCount(e.required), formatCount(e.missing), formatCount(e.expired), e.rate === null ? '' : `${e.rate}%`]),
          source: behind > behindRows.length ? `The ${behindRows.length} lowest rates of ${formatCount(behind)} employees missing or holding expired PPE` : undefined,
        },
      ]
    : [{ kind: 'callout', tone: 'good', text: 'Every employee with a PPE matrix holds everything it requires.' }];

  const renewalBlocks: Block[] = r.items
    ? [
        {
          kind: 'chart',
          chart: { kind: 'bar', title: 'Renewals by due date', unit: 'items', categories: ['Overdue', 'Next 7 days', '8 to 30 days'], series: [{ name: 'Items', values: [r.overdue, r.dueIn7Days, dueLater] }] },
          source: 'PPE currently held, by renewal date, as of the day the report was run',
        },
        {
          kind: 'table',
          columns: [{ header: 'Employee', width: 2 }, { header: 'Section', width: 1.6 }, { header: 'Items due', align: 'right' }, { header: 'Overdue', align: 'right' }, { header: 'Earliest due', align: 'right' }],
          rows: renewals.rows.map((e) => [e.employee.name, e.employee.section?.name ?? '', formatCount(e.itemCount), formatCount(e.overdueCount), longDate(e.earliestDue)]),
          source: renewals.count > renewals.rows.length ? `The ${renewals.rows.length} earliest of ${formatCount(renewals.count)} employees with renewals overdue or due in 30 days` : undefined,
        },
      ]
    : [{ kind: 'callout', tone: 'good', text: 'No PPE is overdue or due for renewal in the next 30 days.' }];

  const sections: Section[] = [
    {
      id: 'summary',
      title: 'Summary',
      blocks: [
        {
          kind: 'kpis',
          items: [
            { label: 'Average compliance', value: average ?? 'n/a', note: rated ? `${formatPct(s.full, rated)} of employees with a matrix fully compliant` : 'No employee has a PPE matrix', tone: s.averageRate === null ? 'neutral' : s.averageRate >= 90 ? 'good' : s.averageRate >= 70 ? 'warn' : 'bad' },
            { label: 'Fully compliant', value: formatCount(s.full), note: `of ${formatCount(employees)} active employees` },
            { label: 'Missing or expired PPE', value: formatCount(behind), note: `${formatCount(s.none)} hold none of it`, tone: behind ? 'warn' : 'good' },
            { label: 'Renewals overdue', value: formatCount(r.overdue), note: `${formatCount(r.dueIn7Days)} more due in 7 days`, tone: r.overdue ? 'bad' : 'good' },
          ],
        },
      ],
    },
    { id: 'compliance.level', title: 'Compliance by level', blocks: levelBlocks },
    { id: 'compliance.behind', title: 'Employees most behind', blocks: behindBlocks },
    { id: 'renewals', title: 'Renewals overdue and due in 30 days', blocks: renewalBlocks },
  ];

  return {
    sections,
    subtitle: `As at ${longDate(new Date())}`,
    facts: {
      period: { from, to },
      snapshot: 'Compliance is a point-in-time snapshot taken when the report was run, not a figure for the period',
      employees,
      averageRatePct: s.averageRate,
      levels: { full: s.full, partial: s.partial, none: s.none, noMatrix: s.noMatrix },
      missingOrExpired: behind,
      mostBehind: behindRows.map((e) => ({ employee: e.employee.name, section: e.employee.section.name, jobTitle: e.employee.jobTitle, required: e.required, missing: e.missing, expired: e.expired, ratePct: e.rate })),
      renewals: {
        employees: r.employees,
        items: r.items,
        overdue: r.overdue,
        dueIn7Days: r.dueIn7Days,
        due8To30Days: dueLater,
        earliest: renewals.rows.map((e) => ({ employee: e.employee.name, section: e.employee.section?.name ?? null, items: e.itemCount, overdue: e.overdueCount, earliestDue: longDate(e.earliestDue) })),
      },
    },
  };
};
