import { Op, Sequelize } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { models } from '../../core/db';
import type { QueueQuery } from './schemas';
import { SUMMARY_ATTRIBUTES, baseWhere, employeeInclude, notOwnSql, toRequestSummary } from './service';
import { sizeMatchSql } from '../stock/service';
import { FULFILLABLE } from './workflow';

// Per request, over the lines still owed: how many there are, how many stock covers, and whether
// Stores marked any as back-ordered. Lines for the same item and size share that stock, so each is
// judged against what all of them owe together.
const LINES = `(SELECT COUNT(*) AS open_lines,
                       COUNT(*) FILTER (WHERE COALESCE((SELECT SUM(st.quantity) FROM stocks st
                                                        WHERE st.ppe_item_id = o.ppe_item_id AND NOT st.quarantined AND ${sizeMatchSql('o.size')}), 0)
                                              >= o.owed_together) AS ready_lines,
                       COALESCE(BOOL_OR(o.back_ordered), FALSE) AS back_ordered
                  FROM (SELECT ri.ppe_item_id, ri.size, ri.back_ordered,
                               SUM(ri.quantity - COALESCE(ri.approved_quantity, 0))
                                 OVER (PARTITION BY ri.ppe_item_id, LOWER(TRIM(COALESCE(ri.size, '')))) AS owed_together
                          FROM request_items ri
                         WHERE ri.request_id = "Request"."id" AND ri.quantity > COALESCE(ri.approved_quantity, 0)) o)`;
const QUEUE_ATTRIBUTES = [[Sequelize.literal(`(SELECT to_jsonb(l) FROM ${LINES} l)`), 'lines']] as Array<
  [ReturnType<typeof Sequelize.literal>, string]
>;

export type Availability = 'ready' | 'partial' | 'short' | 'back-ordered';

/** The cap on what the queue loads; approved requests waiting at once are far fewer. */
const QUEUE_LIMIT = 1000;

/**
 * Approved requests waiting to be issued, oldest first, with what stock covers. Classified after
 * loading (the queue is short), so the availability filter and its counts agree.
 */
export const fulfilmentQueue = async (auth: AuthContext, q: QueueQuery) => {
  const rows = await models.Request.findAll({
    where: {
      [Op.and]: [
        ...baseWhere(auth, { q: q.q }),
        { status: { [Op.in]: FULFILLABLE } },
        Sequelize.literal(`TRUE${notOwnSql(auth)}`),
      ],
    },
    attributes: { include: [...SUMMARY_ATTRIBUTES.include, ...QUEUE_ATTRIBUTES] },
    include: [
      employeeInclude(),
      { model: models.Section, as: 'section', attributes: ['id', 'name'] },
      { model: models.Department, as: 'department', attributes: ['id', 'name'] },
    ],
    order: [
      ['updatedAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: QUEUE_LIMIT,
  });
  const all = rows.map((r) => {
    const lines = (r.get('lines') ?? {}) as { open_lines?: number; ready_lines?: number; back_ordered?: boolean };
    const openLines = Number(lines.open_lines ?? 0);
    const readyLines = Number(lines.ready_lines ?? 0);
    const availability: Availability = lines.back_ordered
      ? 'back-ordered'
      : readyLines >= openLines
        ? 'ready'
        : readyLines > 0
          ? 'partial'
          : 'short';
    return { ...toRequestSummary(r, auth), openLines, readyLines, availability };
  });
  const counts = { all: all.length, ready: 0, partial: 0, short: 0, 'back-ordered': 0 } as Record<Availability | 'all', number>;
  for (const r of all) counts[r.availability] += 1;
  const filtered = q.availability ? all.filter((r) => r.availability === q.availability) : all;
  const start = (q.page - 1) * q.pageSize;
  // Only the oldest are shown past the cap; the page says so
  return { rows: filtered.slice(start, start + q.pageSize), count: filtered.length, counts, capped: rows.length === QUEUE_LIMIT };
};
