import { Op, QueryTypes, type Transaction } from 'sequelize';
import { ROLES, type AuthContext } from '../../core/auth';
import { inTransaction, models, sequelize } from '../../core/db';
import { AppError, forbidden, notFound } from '../../core/errors';
import { likeTerm } from '../../core/http';
import { NO_MATCH, seesWholeMine } from '../../core/scope';
import { assertEmployable } from '../employees/lifecycle';
import { closePrevious, RENEWING_TYPES, allocationType, nextRenewal, spendBudget } from '../requests/fulfil';
import { dueDates, matrixFor } from '../requests/eligibility';
import { notifyNextApprovers } from '../requests/notify';
import { batchMatch } from '../stock/service';
import { stampStage } from '../requests/service';
import { OWN_REFUSAL, isOwnRequest } from '../requests/workflow';
import { adjustmentType, noteMovement, restoreStock } from '../stock/ledger';
import type { BulkRequestInput, StoreAdjustInput, StoreIssueInput, StoreListQuery, StoreMinLevelInput, StoreReturnInput } from './schemas';
import { applyStoreDelta, departmentLocation } from './store';

/** HODs and department reps run their department's store; admin may act for any department. */
const KEEPERS = new Set<string>([ROLES.HOD, ROLES.DEPARTMENT_REP]);

const invalid = (field: string, message: string) => new AppError('VALIDATION_FAILED', message, { fieldErrors: { [field]: [message] } });

/** The department the caller acts for: their own, or the one an admin names. */
const actingDepartment = (auth: AuthContext, requested?: string) => {
  if (KEEPERS.has(auth.role)) {
    if (!auth.departmentId) throw forbidden('Your account is not linked to a department');
    if (requested && requested !== auth.departmentId) throw forbidden();
    return auth.departmentId;
  }
  // Admin may act for any department; the line or employee decides which
  if (auth.role === ROLES.ADMIN) return requested ?? null;
  throw forbidden();
};

/** Departments whose stores the caller may see: all for admin, Stores and SHEQ, else their own. */
const visibleDepartment = (auth: AuthContext, requested?: string) => {
  if (seesWholeMine(auth)) return requested ?? null;
  if (!KEEPERS.has(auth.role)) throw forbidden();
  if (requested && requested !== auth.departmentId) throw forbidden();
  return auth.departmentId ?? NO_MATCH;
};

type LineRow = {
  id: string;
  location_id: string;
  location: string;
  department_id: string;
  department: string;
  ppe_item_id: string;
  name: string;
  item_code: string | null;
  size: string | null;
  color: string | null;
  gender: string | null;
  quantity: number;
  min_level: number | null;
  low_stock: boolean;
  unit_cost: string | null;
  updated_at: Date;
  total: string;
};

const toLine = (r: LineRow) => ({
  id: r.id,
  store: { id: r.location_id, name: r.location },
  department: { id: r.department_id, name: r.department },
  item: { id: r.ppe_item_id, name: r.name, itemCode: r.item_code },
  size: r.size,
  color: r.color,
  gender: r.gender,
  quantity: Number(r.quantity),
  minLevel: r.min_level,
  lowStock: r.low_stock,
  unitCost: r.unit_cost === null ? null : Math.round(Number(r.unit_cost) * 100) / 100,
  value: r.unit_cost === null ? null : Math.round(Number(r.unit_cost) * Number(r.quantity) * 100) / 100,
  updatedAt: r.updated_at,
});
export type StoreLine = ReturnType<typeof toLine>;

/** A line with a minimum, at or below it */
export const storeLowSql = (t: string) => `${t}.min_level IS NOT NULL AND ${t}.quantity <= ${t}.min_level`;

const LINE_SQL = `
  SELECT ds.id, ds.location_id, l.name AS location, l.department_id, d.name AS department,
         ds.ppe_item_id, p.name, p.item_code, ds.size, ds.color, ds.gender, ds.quantity, ds.min_level, ${storeLowSql('ds')} AS low_stock, ds.unit_cost, ds.updated_at,
         COUNT(*) OVER () AS total
    FROM department_stocks ds
    JOIN stock_locations l ON l.id = ds.location_id
    JOIN departments d ON d.id = l.department_id
    JOIN ppe_items p ON p.id = ds.ppe_item_id`;

export const listStoreLines = async (auth: AuthContext, q: StoreListQuery) => {
  const departmentId = visibleDepartment(auth, q.departmentId);
  const where = [
    departmentId ? 'l.department_id = :departmentId' : 'TRUE',
    q.inStock === 'true' ? 'ds.quantity > 0' : q.inStock === 'false' ? 'ds.quantity = 0' : 'TRUE',
    q.q ? '(p.name ILIKE :q OR p.item_code ILIKE :q)' : 'TRUE',
    q.lowStock ? storeLowSql('ds') : 'TRUE',
  ].join(' AND ');
  const rows = await sequelize.query<LineRow>(
    `${LINE_SQL} WHERE ${where}
     ORDER BY d.name, p.name ${q.order === 'asc' ? 'ASC' : 'DESC'}, ds.size NULLS FIRST, ds.id
     LIMIT :limit OFFSET :offset`,
    {
      replacements: { departmentId, q: q.q ? likeTerm(q.q) : null, limit: q.pageSize, offset: (q.page - 1) * q.pageSize },
      type: QueryTypes.SELECT,
    }
  );
  return { rows: rows.map(toLine), count: Number(rows[0]?.total ?? 0) };
};

/** Per department store: what it holds and what moved in and out over the last 30 days. */
export const storeSummary = async (auth: AuthContext) => {
  const departmentId = visibleDepartment(auth);
  const rows = await sequelize.query<{
    location_id: string;
    location: string;
    department_id: string;
    department: string;
    lines: string;
    units: string;
    value: string;
    received: string;
    issued: string;
    low: string;
  }>(
    `WITH held AS (
       SELECT location_id, COUNT(*) FILTER (WHERE quantity > 0) AS lines, SUM(quantity) AS units,
              SUM(quantity * COALESCE(unit_cost, 0)) AS value,
              COUNT(*) FILTER (WHERE ${storeLowSql('department_stocks')}) AS low
         FROM department_stocks GROUP BY location_id
     ), moved AS (
       SELECT location_id,
              SUM(quantity) FILTER (WHERE type = 'TRANSFER' AND quantity > 0) AS received,
              -SUM(quantity) FILTER (WHERE type = 'ISSUE') AS issued
         FROM stock_movements WHERE created_at >= NOW() - INTERVAL '30 days' GROUP BY location_id
     )
     SELECT l.id AS location_id, l.name AS location, d.id AS department_id, d.name AS department,
            COALESCE(h.lines, 0) AS lines, COALESCE(h.units, 0) AS units, COALESCE(h.value, 0) AS value,
            COALESCE(m.received, 0) AS received, COALESCE(m.issued, 0) AS issued, COALESCE(h.low, 0) AS low
       FROM stock_locations l
       JOIN departments d ON d.id = l.department_id
       LEFT JOIN held h ON h.location_id = l.id
       LEFT JOIN moved m ON m.location_id = l.id
      WHERE l.type = 'DEPARTMENT' AND (CAST(:departmentId AS uuid) IS NULL OR l.department_id = CAST(:departmentId AS uuid))
      ORDER BY d.name`,
    { replacements: { departmentId }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({
    store: { id: r.location_id, name: r.location },
    department: { id: r.department_id, name: r.department },
    lines: Number(r.lines),
    units: Number(r.units),
    value: Math.round(Number(r.value) * 100) / 100,
    receivedLast30Days: Number(r.received),
    issuedLast30Days: Number(r.issued),
    lowLines: Number(r.low),
  }));
};

/**
 * A department asks Stores for stock in bulk, for no one in particular. A department rep's request
 * goes to the HOD; the HOD's own goes straight to Stores, their approval recorded.
 */
export const createBulkRequest = async (auth: AuthContext, input: BulkRequestInput) => {
  const departmentId = actingDepartment(auth, input.departmentId);
  if (!departmentId) throw invalid('departmentId', 'Choose a department');
  const items = await models.PPEItem.findAll({ where: { id: input.items.map((i) => i.ppeItemId), isActive: { [Op.ne]: false } }, attributes: ['id'] });
  if (items.length !== new Set(input.items.map((i) => i.ppeItemId)).size) throw invalid('items', 'One of the items is no longer in the catalogue');
  const { id, status } = await inTransaction(async (t) => {
    const store = await departmentLocation(t, departmentId);
    if (!store) throw notFound('Department');
    const byHod = auth.role === ROLES.HOD;
    const request = await models.Request.create(
      {
        kind: 'DEPARTMENT',
        employeeId: null,
        departmentId,
        sectionId: null,
        targetLocationId: store.id,
        requestedById: auth.userId,
        requestType: 'annual',
        comment: input.comment,
        status: 'hod-review',
        ...(byHod ? stampStage('hod', 'stores-review', auth.userId, 'Raised by the HOD') : {}),
      },
      { transaction: t }
    );
    await models.RequestItem.bulkCreate(
      input.items.map((i) => ({ requestId: request.id, ppeItemId: i.ppeItemId, quantity: i.quantity, size: i.size })),
      { transaction: t, validate: false }
    );
    return { id: request.id as string, status: request.status as string };
  });
  notifyNextApprovers(id, status, auth.userId);
  return id;
};

type LockedLine = {
  id: string;
  ppe_item_id: string;
  item_name: string;
  replacement_frequency: string | null;
  size: string | null;
  color: string | null;
  gender: string | null;
  quantity: number;
  unit_cost: string | null;
  location: string;
  department_id: string;
};

/** Locks the lines in id order, so two issues from the same store cannot deadlock. */
const lockLines = async (t: Transaction, lineIds: string[]) => {
  const rows = await sequelize.query<LockedLine>(
    `SELECT ds.id, ds.ppe_item_id, p.name AS item_name, p.replacement_frequency, ds.size, ds.color, ds.gender,
            ds.quantity, ds.unit_cost, l.name AS location, l.department_id
       FROM department_stocks ds
       JOIN stock_locations l ON l.id = ds.location_id
       JOIN ppe_items p ON p.id = ds.ppe_item_id
      WHERE ds.id IN (:lineIds)
      ORDER BY ds.id
      FOR UPDATE OF ds`,
    { replacements: { lineIds }, type: QueryTypes.SELECT, transaction: t }
  );
  return new Map(rows.map((r) => [r.id, r]));
};
const lockLine = async (t: Transaction, lineId: string) => (await lockLines(t, [lineId])).get(lineId) ?? null;

const DAY_MS = 86_400_000;

/**
 * Issues from the department's store to one of its employees: the same allocation, renewal date,
 * replacement of earlier issues and budget charge as a Stores issue. An item outside their matrix
 * is refused; one not due yet needs a reason, which is kept on the allocation.
 */
export const issueFromStore = (auth: AuthContext, input: StoreIssueInput) =>
  inTransaction(async (t) => {
    const departmentId = actingDepartment(auth);
    if (isOwnRequest(auth, input.employeeId)) throw forbidden(OWN_REFUSAL);
    const employee = await models.Employee.findByPk(input.employeeId, {
      attributes: ['id', 'firstName', 'lastName', 'sectionId'],
      include: [{ model: models.Section, as: 'section', attributes: ['departmentId'] }],
      transaction: t,
    });
    if (!employee || (auth.role !== ROLES.ADMIN && employee.section?.departmentId !== departmentId)) throw notFound('Employee');
    await assertEmployable(t, employee.id);

    const [matrix, due] = await Promise.all([matrixFor(employee.id), dueDates(employee.id)]);
    const issueDate = new Date();
    const issued: Array<{ allocationId: string; ppeItemId: string; quantity: number; size: string | null }> = [];
    let totalCost = 0;
    const renewed = new Set<string>();
    const locked = await lockLines(t, [...new Set(input.items.map((i) => i.lineId))]);

    for (const [index, entry] of input.items.entries()) {
      const field = `items.${index}`;
      const line = locked.get(entry.lineId);
      if (!line || (auth.role !== ROLES.ADMIN && line.department_id !== departmentId)) throw invalid(field, 'This stock line is not in your department store');
      if (line.department_id !== employee.section?.departmentId) throw invalid(field, 'This stock line is in another department’s store');
      if (!matrix.has(line.ppe_item_id)) throw invalid(field, 'This item is not in the employee’s PPE matrix');
      const dueAt = due.get(line.ppe_item_id);
      const early = !!dueAt && dueAt.getTime() - issueDate.getTime() > DAY_MS;
      if (early && !entry.reason) throw invalid(field, `Not due until ${dueAt!.toISOString().slice(0, 10)}. Give a reason to issue it now.`);

      const months = line.replacement_frequency ? parseInt(line.replacement_frequency, 10) : null;
      const cost = (parseFloat(line.unit_cost ?? '') || 0) * entry.quantity;
      if (RENEWING_TYPES.has(input.requestType) && !renewed.has(line.ppe_item_id)) {
        renewed.add(line.ppe_item_id);
        await closePrevious(employee.id, line.ppe_item_id, issueDate, `Replaced from ${line.location}`, t);
      }
      const allocation = await models.Allocation.create(
        {
          employeeId: employee.id,
          ppeItemId: line.ppe_item_id,
          departmentStockId: line.id,
          issuedById: auth.userId,
          quantity: entry.quantity,
          size: line.size,
          issueDate,
          allocationType: allocationType(input.requestType),
          nextRenewalDate: nextRenewal(issueDate, months && !Number.isNaN(months) ? months : null),
          status: 'active',
          totalCost: cost,
          notes: [`Issued from ${line.location}`, early ? `before due: ${entry.reason}` : entry.reason].filter(Boolean).join('; '),
        },
        { transaction: t }
      );
      const left = await applyStoreDelta(t, line.id, -entry.quantity, { type: 'ISSUE', allocationId: allocation.id as string, reason: entry.reason });
      if (left === null) {
        throw new AppError('INSUFFICIENT_STOCK', `Not enough ${line.item_name}${line.size ? ` (size ${line.size})` : ''}: ${line.quantity} in the store, ${entry.quantity} needed`, {
          lineId: line.id,
          available: Number(line.quantity),
          requested: entry.quantity,
        });
      }
      totalCost += cost;
      issued.push({ allocationId: allocation.id as string, ppeItemId: line.ppe_item_id, quantity: entry.quantity, size: line.size });
    }

    await spendBudget(employee.section?.departmentId ?? departmentId, totalCost, t);
    return { employeeId: employee.id as string, issued, totalCost: Math.round(totalCost * 100) / 100 };
  });

/** Locks a line the caller keeps; admin may act on any. */
const lockOwnLine = async (t: Transaction, auth: AuthContext, lineId: string) => {
  const departmentId = actingDepartment(auth);
  const line = await lockLine(t, lineId);
  if (!line || (auth.role !== ROLES.ADMIN && line.department_id !== departmentId)) throw notFound('Stock line');
  return line;
};

/** A count or loss in a department store, with its reason. */
export const adjustStoreLine = (auth: AuthContext, lineId: string, input: StoreAdjustInput) =>
  inTransaction(async (t) => {
    const line = await lockOwnLine(t, auth, lineId);
    const left = await applyStoreDelta(t, line.id, input.change, {
      type: adjustmentType(input.reasonCode),
      reason: [input.reasonCode, input.note].filter(Boolean).join(': '),
    });
    if (left === null) throw invalid('change', `Only ${line.quantity} in the store`);
    return { lineId: line.id, quantity: left };
  });

/** The level at or below which the line counts as low and raises the daily alert. */
export const setMinLevel = (auth: AuthContext, lineId: string, input: StoreMinLevelInput) =>
  inTransaction(async (t) => {
    const line = await lockOwnLine(t, auth, lineId);
    await sequelize.query(`UPDATE department_stocks SET min_level = :minLevel, updated_at = NOW() WHERE id = :id`, {
      replacements: { id: line.id, minLevel: input.minLevel },
      transaction: t,
    });
    return { lineId: line.id, minLevel: input.minLevel, lowStock: input.minLevel !== null && line.quantity <= input.minLevel };
  });

/** Sends stock back from a department store to Main Stores, onto a matching unbatched line or a new one. */
export const returnToMain = (auth: AuthContext, lineId: string, input: StoreReturnInput) =>
  inTransaction(async (t) => {
    const line = await lockOwnLine(t, auth, lineId);
    const left = await applyStoreDelta(t, line.id, -input.quantity, { type: 'TRANSFER', reason: ['To Main Stores', input.note].filter(Boolean).join(': ') });
    if (left === null) throw invalid('quantity', `Only ${line.quantity} in the store`);

    const reason = ['From ' + line.location, input.note].filter(Boolean).join(': ');
    const same = (col: string, v: string | null) => (v ? { [col]: { [Op.iLike]: v } } : { [col]: { [Op.or]: [null, ''] } });
    const main = await models.Stock.findOne({
      where: { [Op.and]: [{ ppeItemId: line.ppe_item_id }, same('size', line.size), same('color', line.color), { gender: line.gender ? line.gender.toLowerCase() : null }, batchMatch(null)] },
      order: [['createdAt', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (main) {
      await restoreStock(main.id, input.quantity, { transaction: t, movement: { type: 'TRANSFER', reason } });
    } else {
      await noteMovement({ type: 'TRANSFER', reason }, { transaction: t });
      await models.Stock.create(
        {
          ppeItemId: line.ppe_item_id,
          size: line.size,
          color: line.color,
          gender: line.gender,
          quantity: input.quantity,
          unitPriceUSD: line.unit_cost === null ? 0 : Number(line.unit_cost),
        },
        { transaction: t }
      );
    }
    return { lineId: line.id, quantity: left };
  });
