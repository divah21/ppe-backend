import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { ROLES, type AuthContext } from '../../core/auth';
import { isEnabled } from '../../core/features';
import { compliance } from '../allocations/insights';
import { complianceQuery, renewalsQuery } from '../allocations/schemas';
import { renewalsDue } from '../allocations/service';
import { anomalyListQuery } from '../anomalies/schemas';
import { listAnomalies } from '../anomalies/service';
import { dashboardSummary } from '../dashboard/service';
import { dashboardQuery } from '../dashboard/schemas';
import { employeeListQuery } from '../employees/schemas';
import { listEmployees } from '../employees/service';
import { employeeTranscript } from '../employees/transcript';
import { failureAnalytics } from '../failures/analytics';
import { prematureFailures } from '../failures/premature';
import { failureAnalyticsQuery, prematureQuery } from '../failures/schemas';
import { stockListQuery } from '../stock/schemas';
import { listStock, stockShortfalls, stockSummary } from '../stock/service';
import { forecastSummary } from '../valuation/forecast';
import { forecastSummaryQuery, spendingQuery, spendingTotalsQuery } from '../valuation/schemas';
import { listSpending, spendingTotals } from '../valuation/spending';
import { visitorIssueListQuery } from '../visitors/schemas';
import { listVisitorIssues } from '../visitors/service';

/*
 * What the assistant can look up. Every tool reads through an existing service with the asking
 * user's own access, so it sees exactly what they would see on screen. None of them change data.
 */

type Tool = {
  name: string;
  /** Shown to the user as what was looked up */
  label: string;
  description: string;
  input_schema: Anthropic.Tool.InputSchema;
  /** Whether this user may use the tool on this site */
  allowed?: (auth: AuthContext) => Promise<boolean> | boolean;
  run: (auth: AuthContext, input: Record<string, unknown>) => Promise<unknown>;
};

const obj = (properties: Record<string, unknown> = {}, required: string[] = []): Anthropic.Tool.InputSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const oneOf = (values: readonly string[], description: string) => ({ type: 'string', enum: values, description });

const spendAllowed = async (auth: AuthContext) =>
  auth.role === ROLES.ADMIN || auth.role === ROLES.STORES || (auth.role === ROLES.SHEQ && (await isEnabled('sheqSeesSpend')));

const rowsOf = async <T>(p: Promise<{ rows: T[]; count: number }>) => {
  const { rows, count } = await p;
  return { total: count, rows };
};

export const TOOLS: Tool[] = [
  {
    name: 'overview',
    label: 'Overview',
    description: 'Headline figures for the site: requests waiting at each stage, stock alerts, failures and recent activity, for this month, quarter or year.',
    input_schema: obj({ period: oneOf(['month', 'quarter', 'year'], 'Period, default month') }),
    run: (auth, i) => dashboardSummary(auth, dashboardQuery.parse(i)),
  },
  {
    name: 'search_employees',
    label: 'Employees',
    description: 'Find employees by name or works number, with their section, job title and status. Returns up to 20.',
    input_schema: obj({ q: str('Name or works number'), status: oneOf(['active', 'suspended', 'exited'], 'Optional status') }),
    run: (auth, i) => rowsOf(listEmployees(auth, employeeListQuery.parse({ ...i, pageSize: 20 }))),
  },
  {
    name: 'employee_transcript',
    label: 'PPE transcript',
    description: 'One employee’s full PPE history: every issue with date, item, size, cost, reason, who issued it and renewal status, plus transfers.',
    input_schema: obj({ employeeId: str('Employee id from search_employees') }, ['employeeId']),
    run: (auth, i) => employeeTranscript(auth, z.string().uuid().parse(i.employeeId)),
  },
  {
    name: 'stock_levels',
    label: 'Stock levels',
    description: 'Stock lines in the main store with quantity, size, batch and value, plus overall totals. Filter by search text or low stock.',
    input_schema: obj({ q: str('Item name or code'), lowStock: { type: 'boolean', description: 'Only lines at or below their reorder level' } }),
    run: async (_auth, i) => {
      const q = stockListQuery.parse({ q: i.q, lowStock: i.lowStock ? 'true' : undefined, pageSize: 50 });
      const [lines, totals] = await Promise.all([rowsOf(listStock(q)), stockSummary()]);
      return { totals, ...lines };
    },
  },
  {
    name: 'stock_shortfalls',
    label: 'Shortfalls',
    description: 'Items where approved requests need more than is in stock, and how short each one is.',
    input_schema: obj(),
    run: () => stockShortfalls(),
  },
  {
    name: 'compliance',
    label: 'Compliance',
    description: 'PPE compliance: how many employees hold everything their job title requires, and who is missing or expired items.',
    input_schema: obj({ level: oneOf(['full', 'partial', 'none', 'no-matrix'], 'Optional level to list') }),
    run: (auth, i) => compliance(auth, complianceQuery.parse({ ...i, pageSize: 30 })),
  },
  {
    name: 'renewals_due',
    label: 'Renewals due',
    description: 'Employees with PPE due for renewal within a number of days, and overdue renewals.',
    input_schema: obj({ days: int('Days ahead, 1 to 365, default 30') }),
    run: (auth, i) => renewalsDue(auth, renewalsQuery.parse({ ...i, includeOverdue: 'true', pageSize: 30 })),
  },
  {
    name: 'failure_analytics',
    label: 'Failure analytics',
    description: 'Failure reports over recent months: counts by type, item, section and month, replacement rates and early failures.',
    input_schema: obj({ months: int('Months back, 3 to 36, default 12') }),
    run: (auth, i) => failureAnalytics(auth, failureAnalyticsQuery.parse(i)),
  },
  {
    name: 'premature_failures',
    label: 'Early failures',
    description:
      'Failures before the PPE’s expected life, grouped to show the likely cause: one batch across many people points at the batch, one person at handling, one section or job title at conditions.',
    input_schema: obj(
      {
        groupBy: oneOf(['item', 'batch', 'brand', 'section', 'jobTitle', 'employee'], 'How to group'),
        months: int('Months back, 1 to 36, default 12'),
      },
      ['groupBy'],
    ),
    run: (auth, i) => prematureFailures(auth, prematureQuery.parse(i)),
  },
  {
    name: 'visitor_issues',
    label: 'Visitor PPE',
    description: 'PPE issued to visitors, by department and company, and whether it came back.',
    input_schema: obj({ open: { type: 'boolean', description: 'Only issues not yet returned' } }),
    allowed: () => isEnabled('visitorIssues'),
    run: (auth, i) => rowsOf(listVisitorIssues(auth, visitorIssueListQuery.parse({ open: i.open ? 'true' : undefined, pageSize: 50 }))),
  },
  {
    name: 'anomaly_flags',
    label: 'Anomaly flags',
    description: 'Patterns the nightly checks flagged for SHEQ, such as batches failing early or PPE issued before it is due, with evidence and decisions.',
    input_schema: obj({ status: oneOf(['open', 'actioned', 'dismissed'], 'Optional status') }),
    allowed: async (auth) => (auth.role === ROLES.ADMIN || auth.role === ROLES.SHEQ) && (await isEnabled('anomalyReview')),
    run: (_auth, i) => rowsOf(listAnomalies(anomalyListQuery.parse({ ...i, pageSize: 50, sort: 'severity' }))),
  },
  {
    name: 'spend',
    label: 'Spend',
    description: 'PPE spend for a date range: overall totals plus the biggest 25 groups by department, section, item, employee or month.',
    input_schema: obj({
      from: str('Start date YYYY-MM-DD'),
      to: str('End date YYYY-MM-DD'),
      groupBy: oneOf(['department', 'section', 'item', 'employee', 'month'], 'How to break the spend down, default department'),
    }),
    allowed: spendAllowed,
    run: async (auth, i) => {
      const range = spendingTotalsQuery.parse({ from: i.from, to: i.to });
      const [totals, groups] = await Promise.all([spendingTotals(auth, range), rowsOf(listSpending(auth, spendingQuery.parse({ ...i, pageSize: 25 })))]);
      return { totals, ...groups };
    },
  },
  {
    name: 'demand_forecast',
    label: 'Demand forecast',
    description: 'PPE needed for renewals over the coming days against stock on hand, and the cost to cover the gap.',
    input_schema: obj({ days: int('Days ahead, 1 to 365, default 90') }),
    allowed: spendAllowed,
    run: (auth, i) => forecastSummary(auth, forecastSummaryQuery.parse(i)),
  },
];

/** The tools this user may use, in a fixed order so the prompt prefix stays cacheable. */
export const toolsFor = async (auth: AuthContext) => {
  const checks = await Promise.all(TOOLS.map((t) => (t.allowed ? t.allowed(auth) : true)));
  return TOOLS.filter((_, i) => checks[i]);
};

// Tool results go back to the model; long ones are cut so one lookup cannot fill the context
const MAX_RESULT = 30_000;

export const runTool = async (tools: Tool[], auth: AuthContext, name: string, input: unknown) => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { error: true, content: `Unknown tool ${name}` };
  try {
    const out = JSON.stringify(await tool.run(auth, (input ?? {}) as Record<string, unknown>));
    return { error: false, content: out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}… (cut; narrow the question for the rest)` : out };
  } catch (err) {
    const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (err as Error).message;
    return { error: true, content: message };
  }
};
