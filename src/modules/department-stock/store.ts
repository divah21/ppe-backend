import { randomUUID } from 'node:crypto';
import { QueryTypes, type Transaction } from 'sequelize';
import { models, sequelize, type Row } from '../../core/db';
import { noteMovement, type Movement } from '../stock/ledger';

/** The department's store, created the first time it is needed. */
export const departmentLocation = async (t: Transaction, departmentId: string) => {
  const department = await models.Department.findByPk(departmentId, { attributes: ['id', 'name'], transaction: t });
  if (!department) return null;
  await sequelize.query(
    `INSERT INTO stock_locations (id, name, type, department_id)
     SELECT :id, :name, 'DEPARTMENT', :departmentId
      WHERE NOT EXISTS (SELECT 1 FROM stock_locations WHERE type = 'DEPARTMENT' AND department_id = :departmentId)
     ON CONFLICT DO NOTHING`,
    { replacements: { id: randomUUID(), name: `${department.name} store`, departmentId }, transaction: t }
  );
  const [row] = await sequelize.query<{ id: string; name: string }>(
    `SELECT id, name FROM stock_locations WHERE type = 'DEPARTMENT' AND department_id = :departmentId`,
    { replacements: { departmentId }, type: QueryTypes.SELECT, transaction: t }
  );
  return row ?? null;
};

/**
 * Adds a Main Stores line's item to a department store (same item, size, colour and gender), at
 * the cost averaged over what the store already held.
 */
export const receiveIntoStore = async (t: Transaction, locationId: string, stock: Row, quantity: number, movement: Movement) => {
  await noteMovement({ type: 'TRANSFER', ...movement }, { transaction: t });
  const cost = parseFloat(stock.unitPriceUSD) || parseFloat(stock.unitCost) || null;
  await sequelize.query(
    `INSERT INTO department_stocks (id, location_id, ppe_item_id, size, color, gender, unit_cost, quantity)
     VALUES (:id, :locationId, :ppeItemId, NULLIF(TRIM(:size), ''), NULLIF(TRIM(:color), ''), NULLIF(TRIM(:gender), ''), :cost, :quantity)
     ON CONFLICT (location_id, ppe_item_id, LOWER(COALESCE(size, '')), LOWER(COALESCE(color, '')), LOWER(COALESCE(gender, '')))
     DO UPDATE SET
       unit_cost = CASE
         WHEN department_stocks.unit_cost IS NULL OR department_stocks.quantity = 0 THEN EXCLUDED.unit_cost
         WHEN EXCLUDED.unit_cost IS NULL THEN department_stocks.unit_cost
         ELSE (department_stocks.unit_cost * department_stocks.quantity + EXCLUDED.unit_cost * EXCLUDED.quantity)
              / (department_stocks.quantity + EXCLUDED.quantity)
       END,
       quantity = department_stocks.quantity + EXCLUDED.quantity,
       updated_at = NOW()`,
    {
      replacements: {
        id: randomUUID(),
        locationId,
        ppeItemId: stock.ppeItemId,
        size: stock.size ?? '',
        color: stock.color ?? '',
        gender: stock.gender ?? '',
        cost,
        quantity,
      },
      transaction: t,
    }
  );
};

/** Changes a department line by delta, only if it stays at or above zero; the new quantity, or null. */
export const applyStoreDelta = async (t: Transaction, lineId: string, delta: number, movement: Movement) => {
  await noteMovement(movement, { transaction: t });
  const rows = await sequelize.query<{ quantity: number }>(
    `UPDATE department_stocks SET quantity = quantity + :delta, updated_at = NOW()
      WHERE id = :lineId AND quantity + :delta >= 0
      RETURNING quantity`,
    { replacements: { lineId, delta }, type: QueryTypes.SELECT, transaction: t }
  );
  if (rows[0]) return Number(rows[0].quantity);
  // Nothing changed, so the label must not carry over to the next change in this transaction
  await sequelize.query(`SELECT set_config('ppe.movement', '', true)`, { transaction: t });
  return null;
};
