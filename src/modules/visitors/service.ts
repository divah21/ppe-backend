import { randomUUID } from 'node:crypto';
import { QueryTypes, Op, type Transaction } from 'sequelize';
import { ROLES, type AuthContext } from '../../core/auth';
import { inTransaction, models, sequelize } from '../../core/db';
import { AppError, conflict, forbidden, notFound } from '../../core/errors';
import { localDay } from '../../core/dates';
import { likeTerm } from '../../core/http';
import { NO_MATCH, seesWholeMine } from '../../core/scope';
import { applyStoreDelta } from '../department-stock/store';
import { spendBudget } from '../requests/fulfil';
import { notifyNextApprovers } from '../requests/notify';
import type { CreateRequestInput } from '../requests/schemas';
import { insertRequest } from '../requests/service';
import { restoreStock } from '../stock/ledger';
import type { VisitorIssueInput, VisitorIssueListQuery, VisitorReturnInput } from './schemas';

const HOSTS = new Set<string>([ROLES.SECTION_REP, ROLES.DEPARTMENT_REP, ROLES.HOD]);
const invalid = (field: string, message: string) => new AppError('VALIDATION_FAILED', message, { fieldErrors: { [field]: [message] } });

/** The caller's department: their own, or their section's for a section rep. */
const ownDepartment = async (auth: AuthContext, t?: Transaction) => {
  if (auth.departmentId) return auth.departmentId;
  if (!auth.sectionId) return null;
  const section = await models.Section.findByPk(auth.sectionId, { attributes: ['departmentId'], transaction: t });
  return (section?.departmentId as string | null) ?? null;
};

/** Department whose visitors the caller sees: any for admin, Stores and SHEQ, else their own. */
const visibleDepartment = async (auth: AuthContext, requested?: string) => {
  if (seesWholeMine(auth)) return requested ?? null;
  if (!HOSTS.has(auth.role)) throw forbidden();
  const own = (await ownDepartment(auth)) ?? NO_MATCH;
  if (requested && requested !== own) throw forbidden();
  return own;
};

/** Who hosts the visit: a section rep's section, else a section the caller chose in their department. */
const hostOf = async (auth: AuthContext, input: Pick<VisitorIssueInput, 'sectionId' | 'departmentId'>, t: Transaction) => {
  if (auth.role === ROLES.SECTION_REP) {
    if (!auth.sectionId) throw forbidden('Your account is not linked to a section');
    const section = await models.Section.findByPk(auth.sectionId, { attributes: ['id', 'departmentId'], transaction: t });
    if (!section?.departmentId) throw forbidden('Your section is not linked to a department');
    return { sectionId: auth.sectionId, departmentId: section.departmentId as string };
  }
  const departmentId = auth.role === ROLES.ADMIN ? (input.departmentId ?? null) : auth.departmentId;
  if (!departmentId) throw invalid('departmentId', auth.role === ROLES.ADMIN ? 'Choose a department' : 'Your account is not linked to a department');
  if (!input.sectionId) return { sectionId: null, departmentId };
  const section = await models.Section.findByPk(input.sectionId, { attributes: ['id', 'departmentId'], transaction: t });
  if (!section || section.departmentId !== departmentId) throw invalid('sectionId', 'Choose a section in your department');
  return { sectionId: section.id as string, departmentId };
};

type StoreLine = { id: string; ppe_item_id: string; size: string | null; quantity: number; unit_cost: string | null; location: string };

/** The department store's lines of these items, locked in id order so concurrent issues cannot deadlock. */
const storeLines = async (t: Transaction, departmentId: string, ppeItemIds: string[]) =>
  sequelize.query<StoreLine>(
    `SELECT ds.id, ds.ppe_item_id, ds.size, ds.quantity, ds.unit_cost, l.name AS location
       FROM department_stocks ds JOIN stock_locations l ON l.id = ds.location_id
      WHERE l.type = 'DEPARTMENT' AND l.department_id = :departmentId AND ds.ppe_item_id IN (:ppeItemIds) AND ds.quantity > 0
      ORDER BY ds.id
      FOR UPDATE OF ds`,
    { replacements: { departmentId, ppeItemIds }, type: QueryTypes.SELECT, transaction: t }
  );

const fits = (lineSize: string | null, wanted: string | null) =>
  !wanted?.trim() || !lineSize?.trim() || lineSize.trim().toLowerCase() === wanted.trim().toLowerCase();

/**
 * Issues PPE to a visitor from the host department's store, with no approval. Whatever the store
 * cannot cover goes to Stores as one emergency request, past the section and HOD stages.
 */
export const issueToVisitor = async (auth: AuthContext, input: VisitorIssueInput) => {
  if (!HOSTS.has(auth.role) && auth.role !== ROLES.ADMIN) throw forbidden();
  const items = await models.PPEItem.findAll({ where: { id: input.items.map((i) => i.ppeItemId), isActive: { [Op.ne]: false } }, attributes: ['id', 'name'] });
  const names = new Map(items.map((p) => [p.id as string, p.name as string]));
  if (input.items.some((i) => !names.has(i.ppeItemId))) throw invalid('items', 'One of the items is no longer in the catalogue');

  const result = await inTransaction(async (t) => {
    const host = await hostOf(auth, input, t);
    let visitor: { id: string; name: string; company: string | null };
    if (input.visitorId) {
      const [row] = await sequelize.query<{ id: string; name: string; company: string | null; department_id: string | null }>(
        `SELECT id, name, company, department_id FROM visitors WHERE id = :id`,
        { replacements: { id: input.visitorId }, type: QueryTypes.SELECT, transaction: t }
      );
      if (!row || (auth.role !== ROLES.ADMIN && row.department_id !== host.departmentId)) throw invalid('visitorId', 'Choose a visitor of your department');
      visitor = row;
    } else {
      const v = input.visitor!;
      visitor = { id: randomUUID(), name: v.name, company: v.company };
      await sequelize.query(
        `INSERT INTO visitors (id, name, company, id_number, department_id, section_id, visit_date, created_by_id)
         VALUES (:id, :name, :company, :idNumber, :departmentId, :sectionId, COALESCE(CAST(:visitDate AS date), CURRENT_DATE), :userId)`,
        {
          replacements: { ...visitor, idNumber: v.idNumber, departmentId: host.departmentId, sectionId: host.sectionId, visitDate: v.visitDate ?? null, userId: auth.userId },
          transaction: t,
        }
      );
    }

    const issueDate = new Date();
    const issued: Array<{ allocationId: string; ppeItemId: string; quantity: number; size: string | null; store: string }> = [];
    const owed: Array<{ ppeItemId: string; size: string | null; quantity: number }> = [];
    let totalCost = 0;
    const held = host.departmentId ? await storeLines(t, host.departmentId, [...names.keys()]) : [];
    for (const entry of input.items) {
      let left = entry.quantity;
      for (const line of held) {
        if (left === 0) break;
        if (line.ppe_item_id !== entry.ppeItemId || line.quantity <= 0 || !fits(line.size, entry.size)) continue;
        const take = Math.min(left, Number(line.quantity));
        line.quantity = Number(line.quantity) - take;
        const cost = (parseFloat(line.unit_cost ?? '') || 0) * take;
        const allocation = await models.Allocation.create(
          {
            employeeId: null,
            visitorId: visitor.id,
            ppeItemId: entry.ppeItemId,
            departmentStockId: line.id,
            issuedById: auth.userId,
            quantity: take,
            size: line.size ?? entry.size,
            issueDate,
            allocationType: 'emergency',
            nextRenewalDate: null,
            status: 'active',
            totalCost: cost,
            notes: `Visitor issue from ${line.location}`,
          },
          { transaction: t }
        );
        await applyStoreDelta(t, line.id, -take, { type: 'ISSUE', allocationId: allocation.id as string, reason: `Visitor: ${visitor.name}` });
        issued.push({ allocationId: allocation.id as string, ppeItemId: entry.ppeItemId, quantity: take, size: line.size ?? entry.size, store: line.location });
        totalCost += cost;
        left -= take;
      }
      if (left > 0) owed.push({ ppeItemId: entry.ppeItemId, size: entry.size, quantity: left });
    }

    const requestId = owed.length
      ? await insertRequest(
          auth,
          {
            requestType: 'emergency',
            comment: issued.length ? 'Visitor PPE the department store could not cover' : 'Visitor PPE: not in the department store',
            visitor: { name: visitor.name, company: visitor.company ?? undefined },
            items: owed.map((o) => ({ ppeItemId: o.ppeItemId, size: o.size ?? undefined, quantity: o.quantity, reason: 'Visitor' })),
          } as CreateRequestInput,
          { employeeId: null, visitorId: visitor.id, sectionId: host.sectionId, departmentId: host.departmentId, status: 'stores-review' },
          t
        )
      : null;
    await spendBudget(host.departmentId, totalCost, t);
    return { visitorId: visitor.id, issued, requestId, owed, totalCost: Math.round(totalCost * 100) / 100 };
  });
  if (result.requestId) notifyNextApprovers(result.requestId, 'stores-review', auth.userId);
  return result;
};

/** Visitors recorded in the caller's department, newest first, for picking a returning visitor. */
export const searchVisitors = async (auth: AuthContext, q?: string) => {
  const departmentId = await visibleDepartment(auth);
  const rows = await sequelize.query<{ id: string; name: string; company: string | null; id_number: string | null; visit_date: string; department: string | null }>(
    `SELECT v.id, v.name, v.company, v.id_number, v.visit_date, d.name AS department
       FROM visitors v LEFT JOIN departments d ON d.id = v.department_id
      WHERE (CAST(:departmentId AS uuid) IS NULL OR v.department_id = CAST(:departmentId AS uuid))
        AND (CAST(:q AS text) IS NULL OR v.name ILIKE :q OR v.company ILIKE :q OR v.id_number ILIKE :q)
      ORDER BY v.created_at DESC
      LIMIT 20`,
    { replacements: { departmentId, q: q ? likeTerm(q) : null }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({ id: r.id, name: r.name, company: r.company, idNumber: r.id_number, visitDate: r.visit_date, department: r.department }));
};

/** PPE issued to visitors, with whether it came back; never part of employee compliance. */
export const listVisitorIssues = async (auth: AuthContext, q: VisitorIssueListQuery) => {
  const departmentId = await visibleDepartment(auth, q.departmentId);
  const rows = await sequelize.query<{
    total: string;
    id: string;
    visitor_id: string;
    visitor: string;
    company: string | null;
    department: string | null;
    item: string;
    size: string | null;
    quantity: number;
    total_cost: string | null;
    issue_date: Date;
    status: string;
    store: string | null;
    issued_by: string | null;
  }>(
    `SELECT COUNT(*) OVER () AS total, a.id, v.id AS visitor_id, v.name AS visitor, v.company, d.name AS department,
            p.name AS item, a.size, a.quantity, a.total_cost, a.issue_date, a.status,
            COALESCE(dl.name, 'Main Stores') AS store, u.username AS issued_by
       FROM allocations a
       JOIN visitors v ON v.id = a.visitor_id
       JOIN ppe_items p ON p.id = a.ppe_item_id
       LEFT JOIN departments d ON d.id = v.department_id
       LEFT JOIN department_stocks ds ON ds.id = a.department_stock_id
       LEFT JOIN stock_locations dl ON dl.id = ds.location_id
       LEFT JOIN users u ON u.id = a.issued_by_id
      WHERE (CAST(:departmentId AS uuid) IS NULL OR v.department_id = CAST(:departmentId AS uuid))
        AND (CAST(:from AS date) IS NULL OR a.issue_date >= CAST(:from AS date))
        AND (CAST(:to AS date) IS NULL OR a.issue_date < CAST(:to AS date) + 1)
        AND (:open = FALSE OR a.status = 'active')
        AND (CAST(:q AS text) IS NULL OR v.name ILIKE :q OR v.company ILIKE :q OR p.name ILIKE :q)
      ORDER BY a.issue_date ${q.order === 'asc' ? 'ASC' : 'DESC'}, a.id
      LIMIT :limit OFFSET :offset`,
    {
      replacements: {
        departmentId,
        from: q.from ?? null,
        to: q.to ?? null,
        open: q.open === 'true',
        q: q.q ? likeTerm(q.q) : null,
        limit: q.pageSize,
        offset: (q.page - 1) * q.pageSize,
      },
      type: QueryTypes.SELECT,
    }
  );
  return {
    count: Number(rows[0]?.total ?? 0),
    rows: rows.map((r) => ({
      id: r.id,
      visitor: { id: r.visitor_id, name: r.visitor, company: r.company },
      department: r.department,
      item: r.item,
      size: r.size,
      quantity: Number(r.quantity),
      cost: r.total_cost === null ? null : Number(r.total_cost),
      issuedAt: localDay(r.issue_date),
      returned: r.status !== 'active',
      store: r.store,
      issuedBy: r.issued_by,
    })),
  };
};

/** The visitor handed it back: good goes back on the shelf it came from, damaged is only closed. */
export const returnVisitorIssue = (auth: AuthContext, allocationId: string, input: VisitorReturnInput) =>
  inTransaction(async (t) => {
    const departmentId = await visibleDepartment(auth);
    const [owner] = await sequelize.query<{ department_id: string | null }>(
      `SELECT v.department_id FROM allocations a JOIN visitors v ON v.id = a.visitor_id WHERE a.id = :allocationId FOR UPDATE OF a`,
      { replacements: { allocationId }, type: QueryTypes.SELECT, transaction: t }
    );
    if (!owner || (departmentId && owner.department_id !== departmentId)) throw notFound('Visitor issue');
    const allocation = (await models.Allocation.findByPk(allocationId, { transaction: t }))!;
    if (allocation.status !== 'active') throw conflict('This has already been returned');
    if (input.condition === 'good') {
      const movement = { type: 'RETURN' as const, allocationId: allocation.id as string, reason: 'Returned by the visitor' };
      if (allocation.departmentStockId) await applyStoreDelta(t, allocation.departmentStockId, Number(allocation.quantity), movement);
      else if (allocation.stockId) await restoreStock(allocation.stockId, Number(allocation.quantity), { transaction: t, movement });
    }
    const note = `Returned by the visitor${input.condition === 'damaged' ? ', damaged' : ''}${input.note ? `: ${input.note}` : ''}`;
    await allocation.update({ status: 'returned', notes: [allocation.notes, note].filter(Boolean).join('; ') }, { transaction: t });
    return { id: allocation.id as string, condition: input.condition };
  });
