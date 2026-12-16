import { formatCount, formatMoney, formatPct } from '../../../core/report';
import type { Section } from '../../../core/report';
import { listForecast, forecastSummary } from '../../valuation/forecast';
import { forecastQuery, forecastSummaryQuery, spendingQuery, spendingTotalsQuery } from '../../valuation/schemas';
import { listSpending, spendingTotals } from '../../valuation/spending';
import { monthKeys, monthLabel, monthsBack, previousRange } from './dates';
import type { BriefingBuilder } from './types';

export const spendBriefing: BriefingBuilder = async (auth, { from, to }, cur) => {
  const m = (n: number) => formatMoney(n, cur);
  const prev = previousRange(from, to);
  const trendFrom = monthsBack(to, 6);
  const group = (groupBy: 'department' | 'section' | 'item' | 'month', range = { from, to }, pageSize = 10) =>
    listSpending(auth, spendingQuery.parse({ ...range, groupBy, pageSize }));
  const [totals, before, departments, bySection, items, months, demand, short] = await Promise.all([
    spendingTotals(auth, spendingTotalsQuery.parse({ from, to })),
    spendingTotals(auth, spendingTotalsQuery.parse(prev)),
    group('department', { from, to }, 25),
    group('section'),
    group('item'),
    group('month', { from: trendFrom, to }, 12),
    forecastSummary(auth, forecastSummaryQuery.parse({ days: 90 })),
    listForecast(auth, forecastQuery.parse({ days: 90, pageSize: 10, sort: 'shortage', order: 'desc' }), { count: false }),
  ]);
  const byMonth = new Map(months.rows.map((r) => [(r.key ?? r.label).slice(0, 7), r.spent]));
  const trend = monthKeys(trendFrom, to).map((month) => ({ month, spent: byMonth.get(month) ?? 0 }));
  const change = before.spent ? Math.round(((totals.spent - before.spent) / before.spent) * 100) : null;
  const shortRows = short.rows.filter((r) => r.shortage > 0);

  const sections: Section[] = [
    {
      id: 'summary',
      title: 'Summary',
      blocks: [
        {
          kind: 'kpis',
          items: [
            {
              label: 'Spend',
              value: m(totals.spent),
              note: change === null ? 'No spend in the previous period' : `${change >= 0 ? '+' : ''}${change}% vs previous period`,
              tone: change !== null && change > 15 ? 'warn' : 'neutral',
            },
            { label: 'Allocations', value: formatCount(totals.allocationCount), note: `${formatCount(totals.quantity)} items issued` },
            { label: 'Employees issued', value: formatCount(totals.employeeCount), note: `${m(totals.avgPerEmployee)} each on average` },
            {
              label: 'Renewal gap (90 days)',
              value: m(demand.shortageValue),
              note: `${formatCount(demand.totalShortage)} units short`,
              tone: demand.totalShortage ? 'bad' : 'good',
            },
          ],
        },
      ],
    },
    {
      id: 'spend',
      title: 'Spend',
      blocks: [],
      sections: [
        {
          id: 'spend.department',
          title: 'By department',
          blocks: departments.rows.length
            ? [
                {
                  kind: 'chart',
                  chart: { kind: 'bar', title: 'Spend by department', unit: cur, horizontal: departments.rows.length > 6, categories: departments.rows.map((r) => r.label), series: [{ name: 'Spend', values: departments.rows.map((r) => r.spent) }] },
                },
                {
                  kind: 'table',
                  columns: [{ header: 'Department', width: 2 }, { header: 'Spend', align: 'right' }, { header: 'Allocations', align: 'right' }, { header: 'Employees', align: 'right' }, { header: 'Share', align: 'right' }],
                  rows: departments.rows.map((r) => [r.label, m(r.spent), formatCount(r.allocationCount), formatCount(r.employeeCount), formatPct(r.spent, totals.spent)]),
                  total: ['Total', m(totals.spent), formatCount(totals.allocationCount), formatCount(totals.employeeCount), '100%'],
                  source: `PPE issued ${from} to ${to}`,
                },
              ]
            : [{ kind: 'paragraph', text: 'No PPE was issued in this period.' }],
        },
        {
          id: 'spend.trend',
          title: 'Monthly trend',
          blocks: [
            {
              kind: 'chart',
              chart: { kind: 'bar', title: 'Spend by month', unit: cur, categories: trend.map((m) => monthLabel(m.month)), series: [{ name: 'Spend', values: trend.map((m) => m.spent) }] },
              source: `PPE issued from ${trendFrom} to ${to}`,
            },
          ],
        },
        {
          id: 'spend.section',
          title: 'By section',
          blocks: bySection.rows.length
            ? [
                {
                  kind: 'table',
                  columns: [{ header: 'Section', width: 1.6 }, { header: 'Department', width: 1.6 }, { header: 'Spend', align: 'right' }, { header: 'Allocations', align: 'right' }, { header: 'Employees', align: 'right' }],
                  rows: bySection.rows.map((r) => [r.label, r.sublabel ?? '', m(r.spent), formatCount(r.allocationCount), formatCount(r.employeeCount)]),
                  source: bySection.count > bySection.rows.length ? `Top ${bySection.rows.length} of ${bySection.count} sections by spend` : undefined,
                },
              ]
            : [],
        },
        {
          id: 'spend.item',
          title: 'Biggest cost drivers',
          blocks: items.rows.length
            ? [
                { kind: 'chart', chart: { kind: 'bar', horizontal: true, title: 'Top items by spend', unit: cur, categories: items.rows.map((r) => r.label), series: [{ name: 'Spend', values: items.rows.map((r) => r.spent) }] } },
                {
                  kind: 'table',
                  columns: [{ header: 'Item', width: 2.2 }, { header: 'Code' }, { header: 'Quantity', align: 'right' }, { header: 'Employees', align: 'right' }, { header: 'Spend', align: 'right' }, { header: 'Share', align: 'right' }],
                  rows: items.rows.map((r) => [r.label, r.sublabel ?? '', formatCount(r.quantity), formatCount(r.employeeCount), m(r.spent), formatPct(r.spent, totals.spent)]),
                },
              ]
            : [],
        },
      ],
    },
    {
      id: 'demand',
      title: 'Renewal demand and stock',
      blocks: [
        {
          kind: 'chart',
          chart: { kind: 'bar', title: 'Renewals due in the next 90 days', unit: 'units', categories: demand.buckets.map((b) => b.label), series: [{ name: 'Units', values: demand.buckets.map((b) => b.quantity) }] },
          source: 'Renewal dates of PPE currently held, against stock on hand today',
        },
        ...(shortRows.length
          ? [
              {
                kind: 'table' as const,
                columns: [{ header: 'Item', width: 2.2 }, { header: 'Needed', align: 'right' as const }, { header: 'In stock', align: 'right' as const }, { header: 'Short', align: 'right' as const }, { header: 'Cost to cover', align: 'right' as const }],
                rows: shortRows.map((r) => [r.itemName, formatCount(r.required), formatCount(r.currentStock), formatCount(r.shortage), m(r.shortageValue)]),
                total: ['Total', formatCount(demand.totalRequired), '', formatCount(demand.totalShortage), m(demand.shortageValue)],
              },
            ]
          : [{ kind: 'callout' as const, tone: 'good' as const, text: 'Stock on hand covers every renewal due in the next 90 days.' }]),
      ],
    },
  ];

  return {
    sections,
    facts: {
      currency: cur,
      period: { from, to },
      totals,
      previousPeriod: { ...prev, spent: before.spent, allocations: before.allocationCount, changePct: change },
      byDepartment: departments.rows.map((r) => ({ department: r.label, spent: r.spent, allocations: r.allocationCount, employees: r.employeeCount })),
      bySection: bySection.rows.map((r) => ({ section: r.label, department: r.sublabel, spent: r.spent })),
      byItem: items.rows.map((r) => ({ item: r.label, quantity: r.quantity, employees: r.employeeCount, spent: r.spent })),
      byMonth: trend,
      renewals90Days: { ...demand, shortItems: shortRows.map((r) => ({ item: r.itemName, needed: r.required, inStock: r.currentStock, short: r.shortage, cost: r.shortageValue })) },
    },
  };
};
