import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { inTransaction, sequelize } from '../../core/db';
import { AppError } from '../../core/errors';
import type { AlternativesInput } from './schemas';
import { findVisible } from './service';

export type Alternative = { ppeItemId: string; name: string; itemCode: string | null; note: string | null; inStock: number; retired: boolean };

/** Items Stores may offer in place of this one, in the order they are preferred. */
export const listAlternatives = async (ppeItemIds: string[], { withRetired = false } = {}): Promise<Map<string, Alternative[]>> => {
  const out = new Map<string, Alternative[]>();
  if (!ppeItemIds.length) return out;
  const rows = await sequelize.query<{ for_id: string; id: string; name: string; item_code: string | null; note: string | null; in_stock: string; retired: boolean }>(
    `SELECT a.ppe_item_id AS for_id, p.id, p.name, p.item_code, a.note, p.is_active IS FALSE AS retired,
            (SELECT COALESCE(SUM(s.quantity), 0) FROM stocks s WHERE s.ppe_item_id = p.id) AS in_stock
       FROM ppe_item_alternatives a
       JOIN ppe_items p ON p.id = a.alternative_item_id
      WHERE a.ppe_item_id IN (:ids) AND (:withRetired OR p.is_active IS NOT FALSE)
      ORDER BY a.priority, p.name`,
    { replacements: { ids: ppeItemIds, withRetired }, type: QueryTypes.SELECT }
  );
  for (const r of rows) {
    const list = out.get(r.for_id) ?? [];
    list.push({ ppeItemId: r.id, name: r.name, itemCode: r.item_code, note: r.note, inStock: Number(r.in_stock), retired: r.retired });
    out.set(r.for_id, list);
  }
  return out;
};

export const getAlternatives = async (auth: AuthContext, id: string) => {
  await findVisible(auth, id);
  // The editor shows retired ones too, so a save does not drop them unseen
  return (await listAlternatives([id], { withRetired: true })).get(id) ?? [];
};

/** Replaces the list; the order given is the order offered. */
export const setAlternatives = async (auth: AuthContext, id: string, input: AlternativesInput) => {
  await findVisible(auth, id);
  const ids = input.items.map((i) => i.ppeItemId);
  if (ids.includes(id)) throw new AppError('VALIDATION_FAILED', 'An item cannot be its own alternative', { fieldErrors: { items: ['An item cannot be its own alternative'] } });
  if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', 'An alternative is listed twice', { fieldErrors: { items: ['An alternative is listed twice'] } });
  await inTransaction(async (t) => {
    if (ids.length) {
      const [found] = await sequelize.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ppe_items WHERE id IN (:ids)`, {
        replacements: { ids },
        type: QueryTypes.SELECT,
        transaction: t,
      });
      if (Number(found?.n) !== ids.length) throw new AppError('VALIDATION_FAILED', 'One of the alternatives no longer exists', { fieldErrors: { items: ['One of the alternatives no longer exists'] } });
    }
    await sequelize.query(`DELETE FROM ppe_item_alternatives WHERE ppe_item_id = :id`, { replacements: { id }, transaction: t });
    for (const [priority, item] of input.items.entries()) {
      await sequelize.query(
        `INSERT INTO ppe_item_alternatives (id, ppe_item_id, alternative_item_id, note, priority) VALUES (:rid, :id, :alt, :note, :priority)`,
        { replacements: { rid: randomUUID(), id, alt: item.ppeItemId, note: item.note, priority }, transaction: t }
      );
    }
  });
  return getAlternatives(auth, id);
};
