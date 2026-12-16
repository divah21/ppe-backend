import { QueryTypes } from 'sequelize';
import { models, sequelize } from '../../core/db';
import { notFound } from '../../core/errors';
import { likeTerm, pageWindow } from '../../core/http';
import type { MovementListQuery } from './schemas';

type MovementRow = {
  id: string;
  type: string;
  created_at: Date;
  quantity: number;
  balance: number | null;
  unit_cost: string | null;
  reason: string | null;
  stock_id: string | null;
  main_line: boolean;
  size: string | null;
  request_id: string | null;
  location_name: string | null;
  item_id: string | null;
  item_name: string | null;
  item_code: string | null;
  who: string | null;
  person: string | null;
  total: string;
};

// The store is the line's own label until department stores take over location_id.
// Who received an issue: the allocation's employee, else the request's employee or visitor
const SELECT = `
  SELECT COUNT(*) OVER () AS total, m.id, m.type, m.created_at, m.quantity, m.balance, m.unit_cost, m.reason, m.stock_id, s.id IS NOT NULL AS main_line, m.size, m.request_id,
         COALESCE(s.location, loc.name) AS location_name, p.id AS item_id, p.name AS item_name, p.item_code, u.username AS who,
         COALESCE(NULLIF(concat_ws(' ', e."firstName", e."lastName", '(' || e."worksNumber" || ')'), ''), r.visitor_name, v.name || ' (visitor)') AS person
  FROM stock_movements m
  LEFT JOIN stock_locations loc ON loc.id = m.location_id
  LEFT JOIN stocks s ON s.id = m.stock_id
  LEFT JOIN ppe_items p ON p.id = m.ppe_item_id
  LEFT JOIN users u ON u.id = m.user_id
  LEFT JOIN allocations a ON a.id = m.allocation_id
  LEFT JOIN requests r ON r.id = COALESCE(m.request_id, a.request_id)
  LEFT JOIN employees e ON e.id = COALESCE(a.employee_id, r.employee_id)
  LEFT JOIN visitors v ON v.id = a.visitor_id`;

const toMovement = (r: MovementRow) => ({
  id: String(r.id),
  type: r.type,
  at: new Date(r.created_at).toISOString(),
  change: Number(r.quantity),
  balance: r.balance === null ? null : Number(r.balance),
  unitCost: r.unit_cost === null ? null : Number(r.unit_cost),
  by: r.who,
  person: r.person,
  note: r.reason,
  // Department store lines have no stock page
  stockId: r.main_line ? r.stock_id : null,
  size: r.size,
  requestId: r.request_id,
  location: r.location_name,
  item: r.item_id ? { id: r.item_id, name: r.item_name, itemCode: r.item_code } : null,
});
export type StockMovement = ReturnType<typeof toMovement>;

/** One line's movements, newest first. */
export const stockMovements = async (id: string) => {
  if (!(await models.Stock.count({ where: { id } }))) throw notFound('Stock line');
  const rows = await sequelize.query<MovementRow>(`${SELECT} WHERE m.stock_id = :id ORDER BY m.created_at DESC, m.id DESC LIMIT 200`, {
    replacements: { id },
    type: QueryTypes.SELECT,
  });
  return rows.map(toMovement);
};

const EXPORT_LIMIT = 10_000;

/** Every movement across the mine, filtered; the export takes up to EXPORT_LIMIT rows. */
export const listMovements = async (q: MovementListQuery) => {
  const where = ['TRUE'];
  if (q.type) where.push('m.type = :type');
  if (q.ppeItemId) where.push('m.ppe_item_id = :ppeItemId');
  if (q.userId) where.push('m.user_id = :userId');
  // Whole days in the mine's time zone, which the database session uses
  if (q.from) where.push('m.created_at >= CAST(:from AS date)');
  if (q.to) where.push('m.created_at < CAST(:to AS date) + 1');
  if (q.q) where.push('(p.name ILIKE :q OR p.item_code ILIKE :q OR m.reason ILIKE :q)');
  const window = q.format === 'xlsx' ? { limit: EXPORT_LIMIT, offset: 0 } : pageWindow(q);
  const dir = q.order === 'asc' ? 'ASC' : 'DESC';
  const rows = await sequelize.query<MovementRow>(
    `${SELECT} WHERE ${where.join(' AND ')} ORDER BY m.created_at ${dir}, m.id ${dir} LIMIT :limit OFFSET :offset`,
    { replacements: { ...q, q: q.q ? likeTerm(q.q) : undefined, ...window }, type: QueryTypes.SELECT }
  );
  return { rows: rows.map(toMovement), count: Number(rows[0]?.total ?? 0) };
};

export const listLocations = async () =>
  (await sequelize.query<{ id: string; name: string; type: string; department_id: string | null }>(
    `SELECT id, name, type, department_id FROM stock_locations WHERE is_active ORDER BY type = 'MAIN' DESC, name`,
    { type: QueryTypes.SELECT }
  )).map((l) => ({ id: l.id, name: l.name, type: l.type, departmentId: l.department_id }));
