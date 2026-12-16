import { z } from 'zod';
import { ROLES, hasRole, type AuthContext, type Role } from '../../core/auth';
import { isEnabled, type Feature } from '../../core/features';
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
import { PREMATURE_GROUPS, failureAnalyticsQuery, prematureQuery } from '../failures/schemas';
import { stockListQuery } from '../stock/schemas';
import { listStock, stockShortfalls, stockSummary } from '../stock/service';
import { forecastSummary } from '../valuation/forecast';
import { forecastSummaryQuery, spendingQuery, spendingTotalsQuery } from '../valuation/schemas';
import { listSpending, spendingTotals } from '../valuation/spending';
import { visitorIssueListQuery } from '../visitors/schemas';
import { listVisitorIssues } from '../visitors/service';
import { storeListQuery } from '../department-stock/schemas';
import { listStoreLines, storeSummary } from '../department-stock/service';
import { jobTitleMatrixQuery } from '../matrix/schemas';
import { getEligibility, listJobTitleMatrix } from '../matrix/service';
import { ppeItemListQuery } from '../ppe-items/schemas';
import { listPpeItems } from '../ppe-items/service';
import { requestListQuery } from '../requests/schemas';
import { getRequest, listRequests } from '../requests/service';
import { REQUEST_STATUSES } from '../requests/workflow';
import { searchKnowledge } from './knowledge';

/*
 * What Abi can look up. Every tool reads through an existing service with the asking user's own
 * access, and is only offered to the roles whose screens show the same data, so Abi never sees
 * more than the person would on screen. None of them change data.
 */

type Schema = Record<string, unknown>;

type Tool = {
  name: string;
  /** Shown to the user as what was looked up */
  label: string;
  description: string;
  input_schema: Schema;
  /** Whether this user may use the tool on this site */
  allowed?: (auth: AuthContext) => Promise<boolean> | boolean;
  run: (auth: AuthContext, input: Record<string, unknown>) => Promise<unknown>;
  /** The screen that shows what the lookup found, so people can check an answer */
  source?: (input: Record<string, unknown>) => string | null;
};

const obj = (properties: Record<string, unknown> = {}, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const oneOf = (values: readonly string[], description: string) => ({ type: 'string', enum: values, description });

// The same roles (and features) as the routes behind each screen
const roles = (...allowed: Role[]) => (auth: AuthContext) => hasRole(auth, ...allowed);
const rolesWithFeature =
  (feature: Feature, ...allowed: Role[]) =>
  async (auth: AuthContext) =>
    hasRole(auth, ...allowed) && (await isEnabled(feature));

const stockReaders = roles(ROLES.STORES, ROLES.SHEQ);
const spendReaders = async (auth: AuthContext) =>
  hasRole(auth, ROLES.HOD, ROLES.STORES) || (auth.role === ROLES.SHEQ && (await isEnabled('sheqSeesSpend')));
const uuidInput = (v: unknown, what: string) => {
  const parsed = z.string().uuid().safeParse(v);
  if (!parsed.success) throw new Error(`${what} must be an id returned by an earlier lookup`);
  return parsed.data;
};

const isId = (v: unknown): v is string => z.string().uuid().safeParse(v).success;
const searched = (path: string) => (i: Record<string, unknown>) =>
  typeof i.q === 'string' && i.q.trim() ? `${path}?q=${encodeURIComponent(i.q.trim().slice(0, 80))}` : path;
const employeePage = (i: Record<string, unknown>) => (isId(i.employeeId) ? `/v2/employees/${i.employeeId}` : null);

const rowsOf = async <T>(p: Promise<{ rows: T[]; count: number }>) => {
  const { rows, count } = await p;
  return { total: count, rows };
};

export const TOOLS: Tool[] = [
  {
    name: 'help',
    label: 'How the system works',
    description:
      'How the PPE system works: roles and who can do what, request steps and statuses, renewals, the PPE matrix, compliance, transfers, exits, failures, department stores, visitors, notifications, budgets and sign-in. Use it for every "how do I", "who can" or "what does it mean" question.',
    input_schema: obj({ q: str('The question in plain words') }, ['q']),
    run: async (_auth, i) => {
      const found = searchKnowledge(String(i.q ?? ''));
      return found.length ? found : { note: 'Nothing in the guide matches. Say you are not sure rather than guessing.' };
    },
  },
  {
    name: 'overview',
    label: 'Overview',
    source: () => '/v2',
    description: 'Headline figures for the site: requests waiting at each stage, stock alerts, failures and recent activity, for this month, quarter or year.',
    input_schema: obj({ period: oneOf(['month', 'quarter', 'year'], 'Period, default month') }),
    run: (auth, i) => dashboardSummary(auth, dashboardQuery.parse(i)),
  },
  {
    name: 'search_employees',
    label: 'Employees',
    source: searched('/v2/employees'),
    description: 'Find employees by name or works number, with their section, job title and status. Returns up to 20.',
    input_schema: obj({ q: str('Name or works number'), status: oneOf(['active', 'suspended', 'exited'], 'Optional status') }),
    run: (auth, i) => rowsOf(listEmployees(auth, employeeListQuery.parse({ ...i, pageSize: 20 }))),
  },
  {
    name: 'employee_transcript',
    label: 'PPE transcript',
    source: employeePage,
    description: 'One employee’s full PPE history: every issue with date, item, size, cost, reason, who issued it and renewal status, plus transfers.',
    input_schema: obj({ employeeId: str('Employee id from search_employees') }, ['employeeId']),
    run: (auth, i) => employeeTranscript(auth, uuidInput(i.employeeId, 'employeeId')),
  },
  {
    name: 'employee_entitlement',
    label: 'What is due',
    source: employeePage,
    description: 'For one employee: each PPE item their job title and section need, how many, when they last got it and whether it is due now.',
    input_schema: obj({ employeeId: str('Employee id from search_employees') }, ['employeeId']),
    run: (auth, i) => getEligibility(auth, uuidInput(i.employeeId, 'employeeId')),
  },
  {
    name: 'job_title_ppe',
    label: 'PPE matrix',
    source: () => '/v2/matrix/job-titles',
    description: 'The PPE a job title needs (its matrix): items, quantities and whether each is mandatory. Search by job title name.',
    input_schema: obj({ q: str('Job title name or part of it') }, ['q']),
    run: (auth, i) => rowsOf(listJobTitleMatrix(auth, jobTitleMatrixQuery.parse({ q: i.q, pageSize: 10 }))),
  },
  {
    name: 'ppe_catalogue',
    label: 'PPE catalogue',
    source: searched('/v2/catalogue/items'),
    description: 'PPE items in the catalogue: code, name, category, replacement period in months, heavy-use period, sizes and unit. Search by name or code.',
    input_schema: obj({ q: str('Item name, code or category'), category: str('Optional category') }),
    run: (auth, i) => rowsOf(listPpeItems(auth, ppeItemListQuery.parse({ q: i.q, category: i.category, status: 'active', pageSize: 40 }))),
  },
  {
    name: 'requests',
    label: 'Requests',
    source: () => '/v2/requests',
    description:
      'PPE requests the user can see, newest first, with number, employee, type, status and items. "mine" means requests waiting for this user to act. Filter by status, view or search text (request number or employee).',
    input_schema: obj({
      q: str('Request number or employee name'),
      status: oneOf(REQUEST_STATUSES, 'Optional status'),
      view: oneOf(['mine', 'open', 'approval', 'ready', 'fulfilled', 'rejected', 'all'], 'Optional view, default all'),
    }),
    run: (auth, i) => rowsOf(listRequests(auth, requestListQuery.parse({ ...i, pageSize: 25 }))),
  },
  {
    name: 'request_detail',
    label: 'Request detail',
    source: (i) => (isId(i.requestId) ? `/v2/requests/${i.requestId}` : null),
    description: 'One request in full: items and sizes, each approval stage with who decided, when and their comment, and what has been issued.',
    input_schema: obj({ requestId: str('Request id from the requests tool') }, ['requestId']),
    run: (auth, i) => getRequest(auth, uuidInput(i.requestId, 'requestId')),
  },
  {
    name: 'stock_levels',
    label: 'Stock levels',
    source: searched('/v2/stock'),
    description: 'Stock lines in the main store with quantity, size, batch and value, plus overall totals. Filter by search text or low stock.',
    input_schema: obj({ q: str('Item name or code'), lowStock: { type: 'boolean', description: 'Only lines at or below their reorder level' } }),
    allowed: stockReaders,
    run: async (_auth, i) => {
      const q = stockListQuery.parse({ q: i.q, lowStock: i.lowStock ? 'true' : undefined, pageSize: 50 });
      const [lines, totals] = await Promise.all([rowsOf(listStock(q)), stockSummary()]);
      return { totals, ...lines };
    },
  },
  {
    name: 'stock_shortfalls',
    label: 'Shortfalls',
    source: () => '/v2/stock',
    description: 'Items where approved requests need more than is in stock, and how short each one is.',
    input_schema: obj(),
    allowed: stockReaders,
    run: () => stockShortfalls(),
  },
  {
    name: 'department_stock',
    label: 'Department store',
    source: () => '/v2/department-store',
    description: 'Stock held in department stores: totals per department and lines by item and size with quantity and minimum level. HODs and department reps see their own department.',
    input_schema: obj({ q: str('Item name or code'), inStock: { type: 'boolean', description: 'Only lines with stock' } }),
    allowed: rolesWithFeature('departmentStores', ROLES.STORES, ROLES.SHEQ, ROLES.HOD, ROLES.DEPARTMENT_REP),
    run: async (auth, i) => {
      const q = storeListQuery.parse({ q: i.q, inStock: i.inStock ? 'true' : undefined, pageSize: 50 });
      const [summary, lines] = await Promise.all([storeSummary(auth), rowsOf(listStoreLines(auth, q))]);
      return { summary, ...lines };
    },
  },
  {
    name: 'compliance',
    label: 'Compliance',
    source: () => '/v2/allocations/compliance',
    description: 'PPE compliance: how many employees hold everything their job title requires, and who is missing or expired items.',
    input_schema: obj({ level: oneOf(['full', 'partial', 'none', 'no-matrix'], 'Optional level to list') }),
    run: (auth, i) => compliance(auth, complianceQuery.parse({ ...i, pageSize: 30 })),
  },
  {
    name: 'renewals_due',
    label: 'Renewals due',
    source: () => '/v2/allocations/renewals',
    description: 'Employees with PPE due for renewal within a number of days, and overdue renewals.',
    input_schema: obj({ days: int('Days ahead, 1 to 365, default 30') }),
    run: (auth, i) => renewalsDue(auth, renewalsQuery.parse({ ...i, includeOverdue: 'true', pageSize: 30 })),
  },
  {
    name: 'failure_analytics',
    label: 'Failure analytics',
    source: () => '/v2/failures/analytics',
    description: 'Failure reports over recent months: counts by type, item, section and month, replacement rates and early failures.',
    input_schema: obj({ months: int('Months back, 3 to 36, default 12') }),
    run: (auth, i) => failureAnalytics(auth, failureAnalyticsQuery.parse(i)),
  },
  {
    name: 'premature_failures',
    label: 'Early failures',
    source: () => '/v2/failures/analytics',
    description:
      'Failures before the PPE’s expected life, grouped to show the likely cause: one batch across many people points at the batch, one person at handling, one section or job title at conditions.',
    input_schema: obj(
      {
        groupBy: oneOf([...PREMATURE_GROUPS], 'How to group'),
        months: int('Months back, 1 to 36, default 12'),
      },
      ['groupBy'],
    ),
    run: (auth, i) => prematureFailures(auth, prematureQuery.parse(i)),
  },
  {
    name: 'visitor_issues',
    label: 'Visitor PPE',
    source: () => '/v2/visitors',
    description: 'PPE issued to visitors, by department and company, and whether it came back.',
    input_schema: obj({ open: { type: 'boolean', description: 'Only issues not yet returned' } }),
    allowed: rolesWithFeature('visitorIssues', ROLES.SECTION_REP, ROLES.DEPARTMENT_REP, ROLES.HOD, ROLES.STORES, ROLES.SHEQ),
    run: (auth, i) => rowsOf(listVisitorIssues(auth, visitorIssueListQuery.parse({ open: i.open ? 'true' : undefined, pageSize: 50 }))),
  },
  {
    name: 'anomaly_flags',
    label: 'Anomaly flags',
    source: () => '/v2/anomalies',
    description: 'Patterns the nightly checks flagged for SHEQ, such as batches failing early or PPE issued before it is due, with evidence and decisions.',
    input_schema: obj({ status: oneOf(['open', 'actioned', 'dismissed'], 'Optional status') }),
    allowed: rolesWithFeature('anomalyReview', ROLES.SHEQ),
    run: (_auth, i) => rowsOf(listAnomalies(anomalyListQuery.parse({ ...i, pageSize: 50, sort: 'severity' }))),
  },
  {
    name: 'spend',
    label: 'Spend',
    source: () => '/v2/budgets/overview',
    description: 'PPE spend for a date range: overall totals plus the biggest 25 groups by department, section, item, employee or month.',
    input_schema: obj({
      from: str('Start date YYYY-MM-DD'),
      to: str('End date YYYY-MM-DD'),
      groupBy: oneOf(['department', 'section', 'item', 'employee', 'month'], 'How to break the spend down, default department'),
    }),
    allowed: spendReaders,
    run: async (auth, i) => {
      const range = spendingTotalsQuery.parse({ from: i.from, to: i.to });
      const [totals, groups] = await Promise.all([spendingTotals(auth, range), rowsOf(listSpending(auth, spendingQuery.parse({ ...i, pageSize: 25 })))]);
      return { totals, ...groups };
    },
  },
  {
    name: 'demand_forecast',
    label: 'Demand forecast',
    source: () => '/v2/budgets/forecast',
    description: 'PPE needed for renewals over the coming days against stock on hand, and the cost to cover the gap.',
    input_schema: obj({ days: int('Days ahead, 1 to 365, default 90') }),
    allowed: spendReaders,
    run: (auth, i) => forecastSummary(auth, forecastSummaryQuery.parse(i)),
  },
];

const isAllowed = async (tool: Tool, auth: AuthContext) => (tool.allowed ? tool.allowed(auth) : true);

/** The tools this user may use, in a fixed order so the prompt prefix stays cacheable. */
export const toolsFor = async (auth: AuthContext) => {
  const checks = await Promise.all(TOOLS.map((t) => isAllowed(t, auth)));
  return TOOLS.filter((_, i) => checks[i]);
};

/** Whether this person may read what the named tool reads; reports built without the model follow the same rules */
export const canUse = async (auth: AuthContext, name: string) => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  return isAllowed(tool, auth);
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
