import { QueryTypes } from 'sequelize';
import { sequelize } from '../../../core/db';
import { formatCount, longDate } from '../../../core/report';
import type { Block, Section } from '../../../core/report';
import { anomalyListQuery } from '../../anomalies/schemas';
import { anomalySummary, listAnomalies } from '../../anomalies/service';
import type { BriefingBuilder } from './types';

type Flag = Awaited<ReturnType<typeof listAnomalies>>['rows'][number];

/** Who or what the flag is about, most specific first */
const subject = (f: Flag) =>
  f.employee
    ? `${f.employee.name}${f.employee.worksNumber ? ` (${f.employee.worksNumber})` : ''}`
    : f.batchNumber
      ? `${f.ppeItem?.name ?? 'Batch'} · ${f.batchNumber}`
      : (f.ppeItem?.name ?? f.jobTitle?.name ?? f.section?.name ?? f.department?.name ?? f.user?.name ?? f.title);

/** The evidence in one short line: the flag's detail, else its first few figures */
const evidence = (f: Flag) => {
  const text =
    f.detail ??
    Object.entries(f.evidence ?? {})
      .filter(([, v]) => v !== null && typeof v !== 'object')
      .slice(0, 4)
      .map(([k, v]) => `${k}: ${v}`)
      .join(', ');
  return text.length > 90 ? `${text.slice(0, 87)}...` : text;
};

const SEVERITY = ['high', 'medium', 'low'] as const;

export const anomaliesBriefing: BriefingBuilder = async (_auth, { from, to }) => {
  const [open, summary, decisions] = await Promise.all([
    listAnomalies(anomalyListQuery.parse({ status: 'open', pageSize: 50, sort: 'severity' })),
    anomalySummary(),
    sequelize.query<{ status: string; n: string }>(`SELECT status, COUNT(*) AS n FROM anomaly_flags WHERE status IN ('actioned', 'dismissed') GROUP BY status`, {
      type: QueryTypes.SELECT,
    }),
  ]);
  const decided = (status: string) => Number(decisions.find((d) => d.status === status)?.n ?? 0);
  const actioned = decided('actioned');
  const dismissed = decided('dismissed');
  const high = summary.bySeverity.high ?? 0;
  const rules = summary.rules.filter((r) => r.open > 0).sort((a, b) => b.open - a.open);
  const note = 'Open flags as they stand on the day the report was run, from the nightly checks';

  const ruleBlocks: Block[] = rules.length
    ? [
        {
          kind: 'chart',
          chart: { kind: 'bar', horizontal: true, title: 'Open flags by type', unit: 'flags', categories: rules.map((r) => r.label), series: [{ name: 'Open', values: rules.map((r) => r.open) }] },
        },
        {
          kind: 'table',
          columns: [{ header: 'Type', width: 2.4 }, { header: 'Open', align: 'right' }],
          rows: rules.map((r) => [r.label, formatCount(r.open)]),
          total: ['Total', formatCount(summary.open)],
          source: note,
        },
      ]
    : [{ kind: 'callout', tone: 'good', text: 'No flags are open.' }];

  const listBlocks: Block[] = open.rows.length
    ? [
        {
          kind: 'table',
          columns: [{ header: 'Type', width: 1.6 }, { header: 'Subject', width: 1.8 }, { header: 'Severity' }, { header: 'Detected' }, { header: 'Evidence', width: 3 }],
          rows: open.rows.map((f) => [f.ruleLabel, subject(f), f.severity, longDate(f.firstSeenAt as Date), evidence(f)]),
          source: open.count > open.rows.length ? `The ${open.rows.length} most severe of ${formatCount(open.count)} open flags` : note,
        },
      ]
    : [{ kind: 'callout', tone: 'good', text: 'Nothing is waiting for review.' }];

  const sections: Section[] = [
    {
      id: 'summary',
      title: 'Summary',
      blocks: [
        {
          kind: 'kpis',
          items: [
            { label: 'Open flags', value: formatCount(summary.open), note: `${formatCount(summary.bySeverity.medium ?? 0)} medium, ${formatCount(summary.bySeverity.low ?? 0)} low`, tone: summary.open ? 'warn' : 'good' },
            { label: 'High severity', value: formatCount(high), note: 'open, awaiting a decision', tone: high ? 'bad' : 'good' },
            { label: 'Actioned', value: formatCount(actioned), note: 'all time' },
            { label: 'Dismissed', value: formatCount(dismissed), note: 'all time, no action needed' },
          ],
        },
        { kind: 'paragraph', text: `${note}; the period ${longDate(from)} to ${longDate(to)} does not filter them.` },
      ],
    },
    { id: 'anomalies.type', title: 'Flags by type', blocks: ruleBlocks },
    { id: 'anomalies.open', title: 'Open flags', blocks: listBlocks },
  ];

  return {
    sections,
    subtitle: `Open flags as at ${longDate(new Date())}`,
    facts: {
      period: { from, to },
      snapshot: 'Flags as they stand when the report was run, not filtered by the period',
      open: summary.open,
      bySeverity: summary.bySeverity,
      actioned,
      dismissed,
      byType: rules.map((r) => ({ type: r.label, open: r.open })),
      openFlags: open.rows.map((f) => ({ type: f.ruleLabel, subject: subject(f), severity: f.severity, detected: longDate(f.firstSeenAt as Date), evidence: evidence(f) })),
    },
  };
};
