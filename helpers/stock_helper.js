const { sequelize } = require('../database/db');
const { Stock } = require('../models');
const { currentActorId } = require('../src/core/actor');
const { conflict } = require('../src/core/errors');

const q = (name) => sequelize.getQueryInterface().quoteIdentifier(name);
const TABLE = q(Stock.getTableName());
const QUANTITY = q(Stock.rawAttributes.quantity.field);
const UPDATED_AT = q(Stock.rawAttributes.updatedAt.field);
const ID = q(Stock.rawAttributes.id.field);
const QUARANTINED = q(Stock.rawAttributes.quarantined.field);

const assertPositiveInt = (quantity) => {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new RangeError(`Invalid stock quantity: ${quantity}`);
  }
};

/**
 * What the stock ledger trigger records for the next quantity change in this transaction:
 * { type, reason, requestId, allocationId, failureId, userId }. The signed-in user is the default.
 */
const movementContext = (movement) => JSON.stringify({ userId: currentActorId() ?? undefined, ...movement });

// The label covers one change; the actor stays for the whole transaction, so even unlabelled
// changes made later in it (bulk deletes, v1 model updates) record who made them
const SET_CONTEXT = `set_config('ppe.movement', :context, true), set_config('ppe.actor', :actor, true)`;
const contextReplacements = (movement) => ({ context: movementContext(movement), actor: currentActorId() ?? '' });

/** Labels the next change made in this transaction with a plain model create, update or destroy. */
const noteMovement = async (movement, { transaction }) => {
  await sequelize.query(`SELECT ${SET_CONTEXT}`, { replacements: contextReplacements(movement), transaction });
};

/** Runs fn(transaction) with its stock changes labelled, for code that changes lines through the model. */
const withMovement = (movement, fn) =>
  sequelize.transaction(async (transaction) => {
    await noteMovement(movement, { transaction });
    return fn(transaction);
  });

// Applies the change only if the result stays >= 0, so concurrent issues cannot oversell.
// The context is set in the same statement, so the ledger row is labelled even without a transaction.
const applyDelta = async (stockId, delta, transaction, movement) => {
  const [rows] = await sequelize.query(
    `UPDATE ${TABLE} SET ${QUANTITY} = ${QUANTITY} + :delta, ${UPDATED_AT} = NOW()
     FROM (SELECT ${SET_CONTEXT}) ctx
     WHERE ${ID} = :stockId AND ${QUANTITY} + :delta >= 0 AND (NOT :issuing OR NOT ${QUARANTINED})
     RETURNING ${QUANTITY} AS quantity`,
    { replacements: { stockId, delta, issuing: ISSUING.has(movement.type), ...contextReplacements(movement) }, transaction }
  );
  if (rows.length) return rows[0].quantity;
  // Nothing changed: don't let this label the transaction's next change
  if (transaction) await sequelize.query(`SELECT set_config('ppe.movement', '', true)`, { transaction });
  return null;
};

// Quarantine stops stock leaving to people; counts and write-offs of the line still go through
const ISSUING = new Set(['ISSUE', 'TRANSFER']);

/** Issues stock. Returns the new quantity, or null if there is not enough; refuses to issue from a quarantined line. */
const deductStock = async (stockId, quantity, { transaction, movement } = {}) => {
  assertPositiveInt(quantity);
  const left = await applyDelta(stockId, -quantity, transaction, { type: 'ISSUE', ...movement });
  if (left === null) {
    const line = await Stock.findByPk(stockId, { attributes: ['quarantined', 'batchNumber'], transaction });
    if (line?.quarantined && ISSUING.has(movement?.type ?? 'ISSUE')) throw conflict(`Batch ${line.batchNumber || 'on this stock line'} is quarantined and cannot be issued`);
  }
  return left;
};

/** Receives stock. Returns the new quantity, or null if the row is missing (or negative beyond repair by this amount). */
const restoreStock = (stockId, quantity, { transaction, movement } = {}) => {
  assertPositiveInt(quantity);
  return applyDelta(stockId, quantity, transaction, { type: 'RECEIPT', ...movement });
};

// Stock that leaves for good rather than being recounted
const WRITE_OFF_REASONS = new Set(['damage', 'expired', 'theft']);
const adjustmentType = (reasonCode) => (WRITE_OFF_REASONS.has(reasonCode) ? 'WRITE_OFF' : 'ADJUST');

module.exports = { deductStock, restoreStock, noteMovement, withMovement, adjustmentType };
