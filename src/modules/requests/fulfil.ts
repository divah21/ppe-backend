import { Op, type Transaction } from 'sequelize';
import { ROLES, type AuthContext } from '../../core/auth';
import { inTransaction, models, type Row } from '../../core/db';
import { likeTerm } from '../../core/http';
import { AppError, conflict, forbidden, notFound } from '../../core/errors';
import { requestScope } from './policy';
import type { BackOrderInput, FulfilInput } from './schemas';
import { STATUS_LABEL, lockRequest, requestNumber, type Transition } from './service';
import { FULFILLABLE, FULFILLERS, OWN_REFUSAL, isOwnRequest, type RequestStatus } from './workflow';
import { departmentLocation, receiveIntoStore } from '../department-stock/store';
import { assertEmployable } from '../employees/lifecycle';
import { listAlternatives } from '../ppe-items/alternatives';
import { deductStock } from '../stock/ledger';

const invalid = (message: string) => new AppError('VALIDATION_FAILED', message, { fieldErrors: { items: [message] } });

export interface IssuedLine {
  requestItemId: string;
  ppeName: string;
  quantity: number;
  size: string | null;
}

export interface FulfilResult extends Transition {
  issued: IssuedLine[];
  outstanding: Array<{ requestItemId: string; ppeName: string; quantity: number; size: string | null }>;
}

// Same default as the renewals screen, so an item without a frequency is not due again at once
const DEFAULT_RENEWAL_MONTHS = 12;

export const nextRenewal = (issueDate: Date, months: number | null) => {
  const d = new Date(issueDate);
  d.setMonth(d.getMonth() + (months || DEFAULT_RENEWAL_MONTHS));
  return d;
};

// Allocation types have no 'new'; v1 records a new request as a new-employee issue
export const allocationType = (requestType: string | null) => (requestType === 'new' ? 'new-employee' : (requestType ?? 'replacement'));

// These issue the employee's next set, so the set they replace is closed out of renewals
export const RENEWING_TYPES = new Set(['annual', 'replacement']);

/**
 * Issues stock against an approved (or partly issued) request, one allocation per line, as the
 * v1 stores fulfilment does. Every line is capped at what is still outstanding on its item, and the
 * whole issue rolls back if any stock line is short.
 */
export const fulfilRequest = (auth: AuthContext, id: string, input: FulfilInput) =>
  inTransaction<FulfilResult>(async (t) => {
    if (auth.role !== ROLES.ADMIN && !FULFILLERS.includes(auth.role)) throw forbidden();
    const request = await lockRequest(auth, id, t);
    if (isOwnRequest(auth, request.employeeId)) throw forbidden(OWN_REFUSAL);
    await assertEmployable(t, request.employeeId);
    const from = request.status as RequestStatus;
    if (!FULFILLABLE.includes(from)) {
      throw new AppError('INVALID_TRANSITION', `This request is ${STATUS_LABEL[from].toLowerCase()} and cannot be issued`);
    }

    const items = await models.RequestItem.findAll({
      where: { requestId: id },
      include: [{ model: models.PPEItem, as: 'ppeItem' }],
      transaction: t,
    });
    const itemById = new Map(items.map((i) => [i.id as string, i]));
    const stockIds = [...new Set(input.items.map((l) => l.stockId))];
    // Locked in id order up front so two issues drawing on the same lines cannot deadlock
    const stocks = await models.Stock.findAll({
      where: { id: stockIds },
      order: [['id', 'ASC']],
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    // Items a substitute stock line may hold: those already on the request, plus any other item
    const known = new Map(items.filter((i) => i.ppeItem).map((i) => [i.ppeItemId as string, i.ppeItem]));
    const otherIds = [...new Set(stocks.map((s) => s.ppeItemId as string))].filter((pid) => !known.has(pid));
    for (const p of otherIds.length ? await models.PPEItem.findAll({ where: { id: otherIds }, transaction: t }) : []) known.set(p.id, p);
    const stockById = new Map(stocks.map((s) => [s.id as string, s]));
    const toStore = request.kind === 'DEPARTMENT' ? await storeOf(request, t) : null;

    const outstanding = new Map(items.map((i) => [i.id as string, Number(i.quantity) - Number(i.approvedQuantity ?? 0)]));
    const issuedByItem = new Map<string, number>();
    const issued: IssuedLine[] = [];
    let totalCost = 0;
    const issueDate = new Date();
    const renewed = new Set<string>();

    for (const line of input.items) {
      const item = itemById.get(line.requestItemId);
      if (!item) throw invalid('One of the items is not on this request');
      // The client echoes what it saw issued; compared with the value loaded under the request lock
      if (line.issued !== undefined && line.issued !== Number(item.approvedQuantity ?? 0)) {
        throw conflict('Items on this request were issued while you were working. Check the request and try again.');
      }
      const stock = stockById.get(line.stockId);
      const swapped = !!stock && stock.ppeItemId !== item.ppeItemId;
      if (!stock || (swapped && !line.substitutionReason)) {
        throw invalid(`Choose a stock line of ${item.ppeItem?.name ?? 'the requested item'}, or give a reason for issuing another item`);
      }
      // What is actually handed over: the requested item, or the substitute stores chose
      const issuedItem = swapped ? known.get(stock.ppeItemId) : item.ppeItem;
      if (swapped && (!issuedItem || issuedItem.isActive === false)) throw invalid('The substitute item is no longer available');

      const left = outstanding.get(item.id) ?? 0;
      const quantity = Math.min(line.quantity, left);
      if (quantity <= 0) continue;

      const remaining = await deductStock(stock.id, quantity, {
        transaction: t,
        movement: toStore ? { type: 'TRANSFER', requestId: request.id as string, reason: `To ${toStore.name}` } : { requestId: request.id as string },
      });
      if (remaining === null) {
        const fresh = await models.Stock.findByPk(stock.id, { attributes: ['quantity'], transaction: t });
        throw new AppError(
          'INSUFFICIENT_STOCK',
          `Not enough ${issuedItem?.name ?? 'stock'}${stock.size ? ` (size ${stock.size})` : ''} in stock: ${fresh?.quantity ?? 0} available, ${quantity} needed`,
          { requestItemId: item.id, stockId: stock.id, available: Number(fresh?.quantity ?? 0), requested: quantity }
        );
      }

      if (toStore) {
        // A department request moves stock into the department's store; nothing is issued to anyone yet
        await receiveIntoStore(t, toStore.id, stock, quantity, { requestId: request.id as string, reason: 'From Main Stores' });
        outstanding.set(item.id, left - quantity);
        issuedByItem.set(item.id, (issuedByItem.get(item.id) ?? 0) + quantity);
        issued.push({ requestItemId: item.id, ppeName: issuedItem?.name ?? 'PPE item', quantity, size: stock.size || item.size || null });
        continue;
      }

      const issuedId = stock.ppeItemId as string;
      if (RENEWING_TYPES.has(request.requestType) && !renewed.has(issuedId)) {
        renewed.add(issuedId);
        await closePrevious(request.employeeId, issuedId, issueDate, `Replaced by request #${requestNumber(request.id)}`, t);
      }

      const months = issuedItem?.replacementFrequency ? parseInt(issuedItem.replacementFrequency, 10) : null;
      const cost = (parseFloat(stock.unitPriceUSD) || 0) * quantity;
      const size: string | null = stock.size || item.size || null;
      const resized = !!item.size && !!stock.size && !sameSize(stock.size, item.size);
      const sizeNote = resized ? `; size override: ${item.size} → ${stock.size}` : '';
      const swapNote = swapped ? `; issued ${issuedItem?.name} in place of ${item.ppeItem?.name ?? 'the requested item'}` : '';
      // What was asked for is kept beside what was issued, for the substitutions report
      const substitution =
        swapped || resized
          ? {
              substitutionReason: line.substitutionReason ?? (swapped ? 'item-unavailable' : 'size-unavailable'),
              requestedPpeItemId: item.ppeItemId,
              requestedSize: item.size ?? null,
            }
          : {};
      await models.Allocation.create(
        {
          employeeId: request.employeeId,
          ppeItemId: issuedId,
          requestId: request.id,
          requestItemId: item.id,
          stockId: stock.id,
          visitorId: request.visitorId ?? null,
          issuedById: auth.userId,
          quantity,
          size,
          issueDate,
          allocationType: allocationType(request.requestType),
          nextRenewalDate: nextRenewal(issueDate, months && !Number.isNaN(months) ? months : null),
          status: 'active',
          totalCost: cost,
          notes: `Allocated from request #${requestNumber(request.id)}${sizeNote}${swapNote}`,
          ...substitution,
        },
        { transaction: t }
      );

      outstanding.set(item.id, left - quantity);
      issuedByItem.set(item.id, (issuedByItem.get(item.id) ?? 0) + quantity);
      totalCost += cost;
      issued.push({ requestItemId: item.id, ppeName: issuedItem?.name ?? 'PPE item', quantity, size });
    }

    if (issued.length === 0) throw conflict('Everything on this request has already been issued');

    for (const [itemId, qty] of issuedByItem) {
      const item = itemById.get(itemId)!;
      const approvedQuantity = Number(item.approvedQuantity ?? 0) + qty;
      // Nothing left to wait for once the line is fully issued
      const done = approvedQuantity >= Number(item.quantity);
      await item.update({ approvedQuantity, ...(done ? { backOrdered: false, backOrderNote: null } : {}) }, { transaction: t });
    }

    const stillOpen = items.filter((i) => (outstanding.get(i.id) ?? 0) > 0);
    const to: RequestStatus = stillOpen.length ? 'partially-fulfilled' : 'fulfilled';
    await request.update(
      {
        status: to,
        fulfilledDate: issueDate,
        fulfilledByUserId: auth.userId,
        // A partial issue keeps the earlier notes
        ...(input.note ? { fulfilNote: [request.fulfilNote, input.note].filter(Boolean).join('\n') } : {}),
      },
      { transaction: t }
    );

    // Department stock is charged when it is issued to someone, so spend stays per person
    if (!toStore) await spendBudget(await budgetDepartment(request, t), totalCost, t);

    return {
      from,
      to,
      issued,
      outstanding: stillOpen.map((i) => ({
        requestItemId: i.id as string,
        ppeName: (i.ppeItem?.name as string | undefined) ?? 'PPE item',
        quantity: outstanding.get(i.id) ?? 0,
        size: (i.size as string | null) ?? null,
      })),
    };
  });

/** The department store a department request fills. */
const storeOf = async (request: Row, t: Transaction) => {
  const store = request.departmentId ? await departmentLocation(t, request.departmentId) : null;
  if (!store) throw new AppError('INVALID_TRANSITION', 'This department request has no department store to fill');
  return store;
};

/** Marks the employee's earlier allocations of the item as replaced by this request. */
/** Marks the employee's earlier allocations of the item as replaced by this issue. */
export const closePrevious = async (employeeId: string | null, ppeItemId: string, issueDate: Date, note: string, t: Transaction) => {
  if (!employeeId) return;
  const prior = await models.Allocation.findAll({
    where: { employeeId, ppeItemId, status: ['active', 'expired'], issueDate: { [Op.lt]: issueDate } },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const p of prior) {
    await p.update({ status: 'replaced', notes: [p.notes, note].filter(Boolean).join('; ') }, { transaction: t });
  }
};

/**
 * v1 adds the issue cost to the department's budget for the current fiscal year (the department of
 * the employee's section). Overspending is recorded, never a reason to refuse the issue: the model's
 * min(0) rule on the legacy remainingBudget column would otherwise reject the save and roll back the
 * whole issue, so validation is skipped and the legacy columns are written here, floored at 0.
 */
/** The department charged for a request: that of the employee's section, else the request's own. */
const budgetDepartment = async (request: Row, t: Transaction): Promise<string | null> => {
  const employee = request.employeeId
    ? await models.Employee.findByPk(request.employeeId, { attributes: ['sectionId'], transaction: t })
    : null;
  const sectionId = employee?.sectionId ?? request.sectionId;
  const section = sectionId ? await models.Section.findByPk(sectionId, { attributes: ['departmentId'], transaction: t }) : null;
  return section?.departmentId ?? request.departmentId ?? null;
};

export const spendBudget = async (departmentId: string | null, amount: number, t: Transaction) => {
  if (amount <= 0 || !departmentId) return;
  const budget = await models.Budget.findOne({
    where: { departmentId, fiscalYear: new Date().getFullYear() },
    order: [['createdAt', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!budget) return;
  const allocated = parseFloat(budget.allocatedAmount) || 0;
  const spent = Math.round(((parseFloat(budget.totalSpent) || 0) + amount) * 100) / 100;
  await budget.update(
    { totalSpent: spent, totalBudget: allocated, allocatedBudget: spent, remainingBudget: Math.max(0, allocated - spent) },
    { transaction: t, validate: false }
  );
};

// Employee.gender is MALE/FEMALE/OTHER; stock variants are male/female/unisex
const sameSize = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

const stockGender = (g: unknown) => {
  const v = typeof g === 'string' ? g.toLowerCase() : null;
  return v === 'male' || v === 'female' ? v : null;
};

const toStockLine = (s: Row, size: string | null, gender: string | null) => ({
  stockId: s.id as string,
  size: (s.size as string | null) ?? null,
  color: (s.color as string | null) ?? null,
  location: [s.location, s.binLocation].filter(Boolean).join(' / ') || null,
  quantity: Number(s.quantity),
  unitPriceUSD: s.unitPriceUSD === null ? null : Number(s.unitPriceUSD),
  gender: (s.gender as string | null) ?? null,
  matchesSize: !size || !s.size || sameSize(s.size, size),
  matchesGender: !gender || !stockGender(s.gender) || stockGender(s.gender) === gender,
});
type StockLine = ReturnType<typeof toStockLine>;

const bestFirst = (a: StockLine, b: StockLine) =>
  Number(b.matchesSize && b.matchesGender) - Number(a.matchesSize && a.matchesGender) ||
  Number(b.matchesSize) - Number(a.matchesSize) ||
  b.quantity - a.quantity;

/**
 * exact: lines in the requested size cover what is owed; other-size: the item is in stock in
 * other sizes; alternative: only a configured alternative is in stock; none: nothing to offer.
 */
const availabilityOf = (owed: number, lines: StockLine[], alternatives: Array<{ stock: StockLine[] }>) => {
  if (owed <= 0) return 'issued' as const;
  const exact = lines.filter((l) => l.matchesSize).reduce((n, l) => n + l.quantity, 0);
  if (exact >= owed) return 'exact' as const;
  if (lines.length) return 'other-size' as const;
  if (alternatives.some((a) => a.stock.length)) return 'alternative' as const;
  return 'none' as const;
};

/** Stock lines stores can issue from, per outstanding item (matching size and gender first), and the alternatives to offer. */
export const stockOptions = async (auth: AuthContext, id: string) => {
  const request = await models.Request.findOne({
    where: { [Op.and]: [requestScope(auth), { id }] },
    attributes: ['id', 'employeeId'],
  });
  if (!request) throw notFound('Request');
  const employee = request.employeeId
    ? await models.Employee.findByPk(request.employeeId, { attributes: ['gender'] })
    : null;
  const gender = stockGender(employee?.gender);
  const items = await models.RequestItem.findAll({
    where: { requestId: id },
    include: [{ model: models.PPEItem, as: 'ppeItem', attributes: ['id', 'name'] }],
    order: [['createdAt', 'ASC']],
  });
  const requested = [...new Set(items.map((i) => i.ppeItemId as string))];
  const alternatives = await listAlternatives(requested);
  const altIds = [...new Set([...alternatives.values()].flat().map((a) => a.ppeItemId))];
  const stocks = items.length
    ? await models.Stock.findAll({
        where: { ppeItemId: [...new Set([...requested, ...altIds])], quantity: { [Op.gt]: 0 }, quarantined: false },
        order: [['quantity', 'DESC']],
      })
    : [];
  const linesFor = (ppeItemId: string, size: string | null) =>
    stocks
      .filter((s) => s.ppeItemId === ppeItemId)
      .map((s) => toStockLine(s, size, gender))
      .sort(bestFirst);

  return items.map((i) => {
    const size = (i.size as string | null) ?? null;
    const outstanding = Math.max(0, Number(i.quantity) - Number(i.approvedQuantity ?? 0));
    const lines = linesFor(i.ppeItemId, size);
    const alts = (alternatives.get(i.ppeItemId) ?? []).map((a) => ({
      ppeItemId: a.ppeItemId,
      name: a.name,
      note: a.note,
      stock: linesFor(a.ppeItemId, size),
    }));
    return {
      requestItemId: i.id as string,
      ppeItemName: (i.ppeItem?.name as string | undefined) ?? 'PPE item',
      size,
      issued: Number(i.approvedQuantity ?? 0),
      outstanding,
      availability: availabilityOf(outstanding, lines, alts),
      backOrdered: !!i.backOrdered,
      backOrderNote: (i.backOrderNote as string | null) ?? null,
      stock: lines,
      alternatives: alts,
    };
  });
};

/** Stores marks owed lines as waiting for stock, or clears the mark. */
export const setBackOrders = (auth: AuthContext, id: string, input: BackOrderInput) =>
  inTransaction(async (t) => {
    const request = await lockRequest(auth, id, t);
    if (!FULFILLABLE.includes(request.status as RequestStatus)) {
      throw new AppError('INVALID_TRANSITION', 'Only approved requests waiting to be issued can be back-ordered');
    }
    const items = await models.RequestItem.findAll({ where: { requestId: id }, transaction: t });
    const byId = new Map(items.map((i) => [i.id as string, i]));
    const changed: Array<{ requestItemId: string; backOrdered: boolean; newly: boolean }> = [];
    for (const line of input.items) {
      const item = byId.get(line.requestItemId);
      if (!item) throw invalid('One of the items is not on this request');
      if (line.backOrdered && Number(item.approvedQuantity ?? 0) >= Number(item.quantity)) throw invalid('This item has already been issued in full');
      const newly = line.backOrdered && !item.backOrdered;
      await item.update({ backOrdered: line.backOrdered, backOrderNote: line.backOrdered ? line.note : null }, { transaction: t });
      changed.push({ requestItemId: item.id as string, backOrdered: line.backOrdered, newly });
    }
    return { requestId: id, employeeId: (request.employeeId as string | null) ?? null, changed };
  });

/** Stock of other PPE items stores can issue in place of a requested one that is out of stock. */
export const substituteOptions = async (auth: AuthContext, id: string, q: string) => {
  const request = await models.Request.findOne({ where: { [Op.and]: [requestScope(auth), { id }] }, attributes: ['id'] });
  if (!request) throw notFound('Request');
  const term = likeTerm(q);
  const stocks = await models.Stock.findAll({
    where: { quantity: { [Op.gt]: 0 }, quarantined: false },
    include: [
      {
        model: models.PPEItem,
        as: 'ppeItem',
        required: true,
        attributes: ['id', 'name', 'itemCode', 'category'],
        where: { isActive: { [Op.ne]: false }, [Op.or]: [{ name: { [Op.iLike]: term } }, { itemCode: { [Op.iLike]: term } }] },
      },
    ],
    order: [
      [{ model: models.PPEItem, as: 'ppeItem' }, 'name', 'ASC'],
      ['size', 'ASC'],
    ],
    limit: 30,
  });
  return stocks.map((s) => ({
    stockId: s.id as string,
    ppeItemId: s.ppeItem.id as string,
    ppeItemName: s.ppeItem.name as string,
    itemCode: (s.ppeItem.itemCode as string | null) ?? null,
    size: (s.size as string | null) ?? null,
    gender: (s.gender as string | null) ?? null,
    location: [s.location, s.binLocation].filter(Boolean).join(' / ') || null,
    quantity: Number(s.quantity),
    unitPriceUSD: s.unitPriceUSD === null ? null : Number(s.unitPriceUSD),
  }));
};
