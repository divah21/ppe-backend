import { Op, QueryTypes, type Transaction } from 'sequelize';
import { isEnabled } from '../../core/features';
import { models, sequelize } from '../../core/db';
import { logger } from '../../core/logger';

export type Notice = {
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
  entityType?: string;
  entityId?: string | null;
};

/** Runs notice work in the background when in-app notifications are on, logging rather than throwing. */
export const inApp = (fn: () => Promise<unknown>) => {
  void (async () => {
    if (await isEnabled('inAppNotifications')) await fn();
  })().catch((err) => logger.error({ err }, 'In-app notification failed'));
};

export const NAMES_SHOWN = 5;

/** The first few names, then how many more, for a notice body. */
export const listed = (names: string[], total = names.length) =>
  `${names.slice(0, NAMES_SHOWN).join(', ')}${total > NAMES_SHOWN ? ` and ${total - NAMES_SHOWN} more` : ''}`;

/**
 * Writes one notice per person, skipping whoever caused it. With once, skips people who already had
 * a notice of this type about the same thing since the start of the day or month, so digests and
 * threshold warnings arrive once however often they run. Never throws: a notice is not worth failing the action.
 */
export const notify = async (userIds: Array<string | null | undefined>, notice: Notice, except?: string | null, once?: 'day' | 'month') => {
  const ids = [...new Set(userIds.filter((id): id is string => !!id && id !== except))];
  if (ids.length === 0) return;
  try {
    if (!(await isEnabled('inAppNotifications'))) return;
    await sequelize.query(
      `INSERT INTO notifications (user_id, type, title, body, link, entity_type, entity_id)
       SELECT u, :type, :title, :body, :link, :entityType, CAST(:entityId AS uuid) FROM unnest(CAST(ARRAY[:ids] AS uuid[])) AS u
       ${once ? `WHERE NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = u AND n.type = :type
         AND n.entity_id IS NOT DISTINCT FROM CAST(:entityId AS uuid) AND n.created_at >= date_trunc(:once, NOW()))` : ''}`,
      {
        replacements: {
          ids,
          type: notice.type,
          title: notice.title.slice(0, 200),
          body: notice.body?.slice(0, 1000) ?? null,
          link: notice.link ?? null,
          entityType: notice.entityType ?? null,
          entityId: notice.entityId ?? null,
          once: once ?? null,
        },
      },
    );
  } catch (err) {
    logger.error({ err, type: notice.type }, 'In-app notification failed');
  }
};

/** Marks notices about things that no longer need anyone's action as read, e.g. approvals once decided. */
export const settleNotices = async (type: string, entityIds: string[], transaction?: Transaction) => {
  if (entityIds.length === 0) return;
  await sequelize.query(`UPDATE notifications SET read_at = NOW() WHERE type = :type AND entity_id IN (:entityIds) AND read_at IS NULL`, {
    replacements: { type, entityIds },
    transaction,
  });
};

/** Active users with any of these roles, optionally narrowed to a section or department. */

export const userIdsWithRole = async (role: string | string[], where: { sectionId?: string | null; departmentId?: string | null } = {}) => {
  const scope = Object.fromEntries(Object.entries(where).filter(([, v]) => v !== undefined));
  if (Object.values(scope).some((v) => v === null)) return [];
  const users = await models.User.findAll({
    where: { isActive: true, ...scope },
    include: [{ model: models.Role, as: 'role', where: { name: Array.isArray(role) ? { [Op.in]: role } : role }, attributes: [] }],
    attributes: ['id'],
  });
  return users.map((u) => u.id as string);
};

/** Accounts linked to these employees, so a person who also has a login hears about their own PPE. */
export const userIdsForEmployees = async (employeeIds: Array<string | null | undefined>) => {
  const ids = employeeIds.filter((id): id is string => !!id);
  if (ids.length === 0) return [];
  const users = await models.User.findAll({
    where: { employeeId: { [Op.in]: ids }, isActive: true },
    attributes: ['id'],
  });
  return users.map((u) => u.id as string);
};

export const unreadCount = async (userId: string) => {
  const [row] = await sequelize.query<{ n: string }>(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = :userId AND read_at IS NULL`, {
    replacements: { userId },
    type: QueryTypes.SELECT,
  });
  return Number(row?.n ?? 0);
};
