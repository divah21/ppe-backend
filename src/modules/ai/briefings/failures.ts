import { formatCount, formatPct } from '../../../core/report';
import type { Block, Section } from '../../../core/report';
import { failureAnalytics } from '../../failures/analytics';
import { prematureFailures } from '../../failures/premature';
import { failureAnalyticsQuery, prematureQuery } from '../../failures/schemas';
import { monthLabel, periodMonths } from './dates';
import type { BriefingBuilder } from './types';

/** "wear-and-tear" -> "Wear and tear" */
const words = (key: string) => {
  const s = key.replace(/[-_]+/g, ' ').trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : 'Not recorded';
};

const TOP = 10;

export const failuresBriefing: BriefingBuilder = async (auth, { from, to }) => {
  // The failure figures run back from this month, so the period sets only how many months they cover
  const months = periodMonths(from, to);
  const early = (groupBy: 'batch' | 'item' | 'section') => prematureFailures(auth, prematureQuery.parse({ groupBy, months }));
  const [stats, batches, items, bySection] = await Promise.all([
    failureAnalytics(auth, failureAnalyticsQuery.parse({ months })),
    early('batch'),
    early('item'),
    early('section'),
  ]);
  const t = stats.totals;
  const since = monthLabel(stats.trend[0]?.month ?? '');
  const covers = `Failure reports from the start of ${since} to date`;
  const types = Object.entries(stats.byType)
    .map(([key, n]) => ({ type: words(key), failures: Number(n) }))
    .sort((a, b) => b.failures - a.failures);
  const top = stats.topItems[0];
  const earlyOnly = (g: Awaited<ReturnType<typeof early>>) => {
    const all = g.groups.filter((r) => r.premature > 0);
    return { rows: all.slice(0, TOP), total: all.length };
  };
  const earlyBatches = earlyOnly(batches);
  const earlyItems = earlyOnly(items);
  const earlySections = earlyOnly(bySection);

  type Spread = 'people' | 'batches' | 'sections';
  const SPREAD: Record<Spread, string> = { people: 'People', batches: 'Batches', sections: 'Sections' };
  const earlyTable = ({ rows, total }: ReturnType<typeof earlyOnly>, header: string, spread: [Spread, Spread], empty: string): Block[] =>
    rows.length
      ? [
          {
            kind: 'table',
            columns: [{ header, width: 2.4 }, { header: 'Failures', align: 'right' }, { header: 'Early', align: 'right' }, { header: 'Early rate', align: 'right' }, { header: 'Median life used', align: 'right' }, ...spread.map((s) => ({ header: SPREAD[s], align: 'right' as const }))],
            rows: rows.map((r) => [r.label, formatCount(r.failures), formatCount(r.premature), r.prematureRate === null ? '' : `${r.prematureRate}%`, r.medianLifeUsedPct === null ? '' : `${r.medianLifeUsedPct}%`, ...spread.map((s) => formatCount(r[s]))]),
            source: total > rows.length ? `Top ${rows.length} of ${total} groups by early failures` : undefined,
          },
        ]
      : [{ kind: 'callout', tone: 'good', text: empty }];

  const sections: Section[] = [
    {
      id: 'summary',
      title: 'Summary',
      blocks: [
        {
          kind: 'kpis',
          items: [
            { label: 'Failures reported', value: formatCount(t.total), note: `${formatCount(t.open)} still open, ${formatCount(t.criticalOpen)} critical`, tone: t.criticalOpen ? 'bad' : 'neutral' },
            { label: 'Early failures', value: formatCount(t.premature), note: `${formatPct(t.premature, t.total)} of failures, before expected life`, tone: t.premature ? 'warn' : 'good' },
            {
              label: 'Top failing item',
              value: top?.name ?? 'None',
              note: top ? `${formatCount(top.failures)} failures${top.rate === null ? '' : `, ${top.rate} per 100 issued`}` : 'No failures reported',
            },
            { label: 'Average days to close', value: t.averageDaysToClose === null ? 'n/a' : String(t.averageDaysToClose), note: `${formatCount(t.closed)} reports closed` },
          ],
        },
        ...(t.total ? [] : [{ kind: 'callout' as const, tone: 'good' as const, text: `No PPE failures were reported in the last ${months} months.` }]),
      ],
    },
    {
      id: 'failures.trend',
      title: 'Monthly trend',
      blocks: [
        {
          kind: 'chart',
          chart: { kind: 'line', title: 'Failures reported by month', unit: 'reports', categories: stats.trend.map((m) => monthLabel(m.month)), series: [{ name: 'Failures', values: stats.trend.map((m) => m.count) }] },
          source: covers,
        },
      ],
    },
    {
      id: 'failures.type',
      title: 'By failure type',
      blocks: types.length
        ? [
            { kind: 'chart', chart: { kind: 'donut', title: 'Failures by type', unit: 'reports', categories: types.map((x) => x.type), series: [{ name: 'Failures', values: types.map((x) => x.failures) }] } },
            {
              kind: 'table',
              columns: [{ header: 'Failure type', width: 2 }, { header: 'Failures', align: 'right' }, { header: 'Share', align: 'right' }],
              rows: types.map((x) => [x.type, formatCount(x.failures), formatPct(x.failures, t.total)]),
              total: ['Total', formatCount(t.total), '100%'],
            },
          ]
        : [{ kind: 'paragraph', text: 'No failures were reported in these months.' }],
    },
    {
      id: 'failures.item',
      title: 'By item',
      blocks: stats.topItems.length
        ? [
            { kind: 'chart', chart: { kind: 'bar', horizontal: true, title: 'Items with the most failures', unit: 'reports', categories: stats.topItems.map((i) => i.name), series: [{ name: 'Failures', values: stats.topItems.map((i) => i.failures) }, { name: 'Early', values: stats.topItems.map((i) => i.premature) }] } },
            {
              kind: 'table',
              columns: [{ header: 'Item', width: 2.4 }, { header: 'Failures', align: 'right' }, { header: 'Early', align: 'right' }, { header: 'Issued', align: 'right' }, { header: 'Per 100 issued', align: 'right' }],
              rows: stats.topItems.map((i) => [i.name, formatCount(i.failures), formatCount(i.premature), formatCount(i.issued), i.rate === null ? '' : String(i.rate)]),
              source: 'Issued counts the same items given to the same people over the same months',
            },
          ]
        : [{ kind: 'paragraph', text: 'No failures were reported in these months.' }],
    },
    {
      id: 'failures.early',
      title: 'Early failures',
      blocks: [{ kind: 'paragraph', text: 'Failures before the PPE’s expected life. One batch failing across many people points at the batch; one section failing across batches points at conditions there.' }],
      sections: [
        { id: 'failures.early.batch', title: 'By batch', blocks: earlyTable(earlyBatches, 'Item and batch', ['people', 'sections'], 'No batch has failed early in these months.') },
        { id: 'failures.early.item', title: 'By item', blocks: earlyTable(earlyItems, 'Item', ['batches', 'sections'], 'No item has failed early in these months.') },
        { id: 'failures.early.section', title: 'By section', blocks: earlyTable(earlySections, 'Section', ['people', 'batches'], 'No section has had early failures in these months.') },
      ],
    },
  ];

  const earlyFacts = ({ rows }: ReturnType<typeof earlyOnly>) =>
    rows.map((r) => ({ group: r.label, failures: r.failures, early: r.premature, earlyRatePct: r.prematureRate, medianLifeUsedPct: r.medianLifeUsedPct, people: r.people, sections: r.sections, batches: r.batches }));

  return {
    sections,
    subtitle: `The last ${months} months, ${since} to date`,
    facts: {
      monthsCovered: months,
      covers,
      totals: { failures: t.total, open: t.open, closed: t.closed, criticalOpen: t.criticalOpen, early: t.premature, averageDaysToClose: t.averageDaysToClose },
      byMonth: stats.trend.map((m) => ({ month: m.month, failures: m.count })),
      byType: types,
      byItem: stats.topItems.map((i) => ({ item: i.name, failures: i.failures, early: i.premature, issued: i.issued, per100Issued: i.rate })),
      earlyByBatch: earlyFacts(earlyBatches),
      earlyByItem: earlyFacts(earlyItems),
      earlyBySection: earlyFacts(earlySections),
    },
  };
};
