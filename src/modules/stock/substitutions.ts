import { QueryTypes } from 'sequelize';
import { sequelize } from '../../core/db';
import type { SubstitutionQuery } from './schemas';

/**
 * What was asked for and what was issued instead, grouped, most often first. A requested size or
 * item that keeps being swapped is one Stores should order more of.
 */
export const substitutionSummary = async (q: SubstitutionQuery) => {
  const rows = await sequelize.query<{
    requested_item_id: string;
    requested_item: string;
    requested_size: string | null;
    issued_item_id: string;
    issued_item: string;
    issued_size: string | null;
    reason: string;
    times: string;
    quantity: string;
    last_at: Date;
  }>(
    `SELECT a.requested_ppe_item_id AS requested_item_id, rp.name AS requested_item, NULLIF(a.requested_size, '') AS requested_size,
            a.ppe_item_id AS issued_item_id, ip.name AS issued_item, NULLIF(a.size, '') AS issued_size,
            a.substitution_reason AS reason, COUNT(*) AS times, SUM(a.quantity) AS quantity, MAX(a.issue_date) AS last_at
       FROM allocations a
       JOIN ppe_items rp ON rp.id = a.requested_ppe_item_id
       JOIN ppe_items ip ON ip.id = a.ppe_item_id
      WHERE a.substitution_reason IS NOT NULL
        AND (CAST(:from AS date) IS NULL OR a.issue_date >= CAST(:from AS date))
        AND (CAST(:to AS date) IS NULL OR a.issue_date < CAST(:to AS date) + 1)
      GROUP BY 1, 2, 3, 4, 5, 6, 7
      ORDER BY SUM(a.quantity) DESC, rp.name
      LIMIT 500`,
    { replacements: { from: q.from ?? null, to: q.to ?? null }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({
    requested: { ppeItemId: r.requested_item_id, name: r.requested_item, size: r.requested_size },
    issued: { ppeItemId: r.issued_item_id, name: r.issued_item, size: r.issued_size },
    reason: r.reason,
    times: Number(r.times),
    quantity: Number(r.quantity),
    lastIssued: r.last_at,
  }));
};
