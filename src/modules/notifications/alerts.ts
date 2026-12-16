import cron from 'node-cron';
import { QueryTypes } from 'sequelize';
import { ROLES, type AuthContext } from '../../core/auth';
import { APP_TIME_ZONE } from '../../core/dates';
import { sequelize } from '../../core/db';
import { logger } from '../../core/logger';
import { awaitingRenewal, dueSql } from '../allocations/rules';
import { budgetSummary } from '../budgets/service';
import { settingValue } from '../settings/service';
import { lowSql } from '../stock/service';
import { isEnabled } from '../../core/features';
import { storeLowSql } from '../department-stock/service';
import { inApp, notify, userIdsWithRole } from './store';

const NAMES_SHOWN = 5;

const listed = (names: string[], total: number) =>
  `${names.slice(0, NAMES_SHOWN).join(', ')}${total > NAMES_SHOWN ? ` and ${total - NAMES_SHOWN} more` : ''}`;
const lines = (n: number) => `${n} ${n === 1 ? 'line is' : 'lines are'}`;
// Line count, items and the first few item names, from rows joined to ppe_items as p
const LOW_TOTALS = `COUNT(*)::int AS total, COUNT(DISTINCT p.name)::int AS items, (ARRAY_AGG(DISTINCT p.name ORDER BY p.name))[1:${NAMES_SHOWN}] AS names`;

/** Main-store lines at or below their minimum level, as the Stock page's low-stock filter counts them. */
export const lowStockAlert = async () => {
  if (!(await settingValue('notifications', 'lowStockAlerts'))) return 0;
  const [row] = await sequelize.query<{ total: number; items: number; names: string[] | null }>(
    `SELECT ${LOW_TOTALS}
     FROM stocks s JOIN ppe_items p ON p.id = s.ppe_item_id
     WHERE ${lowSql('s')}`,
    { type: QueryTypes.SELECT }
  );
  if (!row?.total) return 0;
  await notify(
    await userIdsWithRole([ROLES.STORES, ROLES.SHEQ]),
    {
      type: 'stock.low',
      title: `${lines(row.total)} at or below minimum`,
      body: listed(row.names ?? [], row.items),
      link: '/v2/stock?lowStock=true',
    },
    null,
    'day'
  );
  return row.total;
};

/**
 * Department store lines at or below the minimum their department set: one notice per department to
 * its HOD and department reps, and one to Stores listing every department that is low.
 */
export const departmentLowStockAlert = async () => {
  if (!(await isEnabled('departmentStores')) || !(await settingValue('notifications', 'lowStockAlerts'))) return 0;
  const rows = await sequelize.query<{ department_id: string; department: string; total: number; items: number; names: string[] }>(
    `SELECT l.department_id, MIN(d.name) AS department, ${LOW_TOTALS}
       FROM department_stocks ds
       JOIN stock_locations l ON l.id = ds.location_id
       JOIN departments d ON d.id = l.department_id
       JOIN ppe_items p ON p.id = ds.ppe_item_id
      WHERE ${storeLowSql('ds')}
      GROUP BY l.department_id
      ORDER BY MIN(d.name)`,
    { type: QueryTypes.SELECT }
  );
  if (!rows.length) return 0;
  const send = async (ids: Promise<string[]>, notice: { title: string; body: string; entityType?: string; entityId?: string }) =>
    notify(await ids, { type: 'department-stock.low', link: '/v2/department-store?lowStock=true', ...notice }, null, 'day');
  const total = rows.reduce((n, r) => n + r.total, 0);
  await Promise.all([
    ...rows.map((r) =>
      send(userIdsWithRole([ROLES.HOD, ROLES.DEPARTMENT_REP], { departmentId: r.department_id }), {
        title: `${lines(r.total)} at or below minimum in the ${r.department} store`,
        body: listed(r.names, r.items),
        entityType: 'Department',
        entityId: r.department_id,
      })
    ),
    send(userIdsWithRole(ROLES.STORES), {
      title: `${lines(total)} at or below minimum in department stores`,
      body: listed(rows.map((r) => `${r.department} (${r.total})`), rows.length),
    }),
  ]);
  return total;
};

/** One digest per section rep: PPE in their section due for renewal within the warning window. */
export const renewalsAlert = async () => {
  if (!(await settingValue('notifications', 'ppeExpiryAlerts'))) return 0;
  const days = Number(await settingValue('notifications', 'expiryDaysBefore'));
  const sections = await sequelize.query<{ section_id: string; due: number }>(
    `SELECT e."sectionId" AS section_id, COUNT(*)::int AS due
     FROM allocations a
     JOIN employees e ON e.id = a.employee_id
     JOIN ppe_items p ON p.id = a.ppe_item_id
     WHERE ${awaitingRenewal('a', 'e')} AND ${dueSql('a', 'p')} < NOW() + make_interval(days => :days)
     GROUP BY e."sectionId"`,
    { replacements: { days }, type: QueryTypes.SELECT }
  );
  for (const s of sections) {
    await notify(
      await userIdsWithRole(ROLES.SECTION_REP, { sectionId: s.section_id }),
      {
        type: 'renewals.due',
        title: `${s.due} PPE ${s.due === 1 ? 'item is' : 'items are'} due for renewal within ${days} days`,
        body: 'Includes anything already overdue. Raise renewal requests from the Renewals tab.',
        link: `/v2/allocations/renewals?includeOverdue=true&days=${days}`,
        entityType: 'Section',
        entityId: s.section_id,
      },
      null,
      'day'
    );
  }
  return sections.length;
};

/** Departments past the budget alert threshold for this year; once a month each. */
export const budgetAlert = async () => {
  if (!(await settingValue('notifications', 'budgetAlerts'))) return 0;
  const threshold = Number(await settingValue('notifications', 'budgetThreshold'));
  const { departments } = await budgetSummary({ role: ROLES.ADMIN } as AuthContext, new Date().getFullYear());
  const stretched = departments.filter((d) => d.allocated > 0 && d.utilisationPercent >= threshold);
  const admins = await userIdsWithRole(ROLES.ADMIN);
  for (const d of stretched) {
    await notify(
      [...admins, ...(await userIdsWithRole(ROLES.HOD, { departmentId: d.departmentId }))],
      {
        type: 'budget.threshold',
        title: `${d.departmentName} has used ${Math.round(d.utilisationPercent)}% of its PPE budget`,
        link: '/v2/budgets',
        entityType: 'Department',
        entityId: d.departmentId,
      },
      null,
      'month'
    );
  }
  return stretched.length;
};

export const runAlerts = async () => {
  const results: Record<string, number | string> = {};
  for (const [name, alert] of Object.entries({ lowStock: lowStockAlert, departmentLowStock: departmentLowStockAlert, renewals: renewalsAlert, budgets: budgetAlert })) {
    // One failing alert does not stop the others
    results[name] = await alert().catch((err: unknown) => {
      logger.error({ err, alert: name }, 'Alert failed');
      return 'failed';
    });
  }
  return results;
};

/** Daily digests at 06:00 site time, on sites with in-app notifications. */
export const scheduleAlerts = () => {
  cron.schedule('0 6 * * *', () => inApp(async () => logger.info({ results: await runAlerts() }, 'Alerts ran')), { timezone: APP_TIME_ZONE });
};
