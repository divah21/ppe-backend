/** A screen in the app that shows what a lookup found, so people can check an answer. */
export type Source = { label: string; href: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : null);
const withQuery = (path: string, q: unknown) => (typeof q === 'string' && q.trim() ? `${path}?q=${encodeURIComponent(q.trim().slice(0, 80))}` : path);

const LINKS: Record<string, (input: Record<string, unknown>) => string | null> = {
  overview: () => '/v2',
  search_employees: (i) => withQuery('/v2/employees', i.q),
  employee_transcript: (i) => (idOf(i.employeeId) ? `/v2/employees/${idOf(i.employeeId)}` : null),
  employee_entitlement: (i) => (idOf(i.employeeId) ? `/v2/employees/${idOf(i.employeeId)}` : null),
  job_title_ppe: () => '/v2/matrix/job-titles',
  ppe_catalogue: (i) => withQuery('/v2/catalogue/items', i.q),
  requests: () => '/v2/requests',
  request_detail: (i) => (idOf(i.requestId) ? `/v2/requests/${idOf(i.requestId)}` : null),
  stock_levels: (i) => withQuery('/v2/stock', i.q),
  stock_shortfalls: () => '/v2/stock',
  department_stock: () => '/v2/department-store',
  compliance: () => '/v2/allocations/compliance',
  renewals_due: () => '/v2/allocations/renewals',
  failure_analytics: () => '/v2/failures/analytics',
  premature_failures: () => '/v2/failures/analytics',
  visitor_issues: () => '/v2/visitors',
  anomaly_flags: () => '/v2/anomalies',
  spend: () => '/v2/budgets/overview',
  demand_forecast: () => '/v2/budgets/forecast',
};

/** The screen for a lookup, or null when there is none (the help guide) or the input does not name a record. */
export const sourceFor = (tool: string, label: string, input: Record<string, unknown>): Source | null => {
  const href = LINKS[tool]?.(input) ?? null;
  return href ? { label, href } : null;
};
