import { Router } from 'express';
import { QueryTypes } from 'sequelize';
import { z } from 'zod';
import { authenticate, getAuth } from '../../core/auth';
import { requireFeature } from '../../core/features';
import { sequelize } from '../../core/db';
import { notFound } from '../../core/errors';
import { listQuery, ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { unreadCount } from './store';

const router = Router();
router.use(authenticate, requireFeature('inAppNotifications'));

const notificationListQuery = listQuery(['createdAt'], {
  unread: z.enum(['true']).optional(),
});

type NoticeRow = {
  total: string;
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  entity_type: string | null;
  entity_id: string | null;
  read_at: Date | null;
  created_at: Date;
};

// Every route reads only the caller's own notices, so any signed-in role may use them
router.get(
  '/',
  route(async (req, res) => {
    const q = parse(notificationListQuery, req.query);
    const { userId } = getAuth(req);
    const rows = await sequelize.query<NoticeRow>(
      `SELECT COUNT(*) OVER () AS total, id, type, title, body, link, entity_type, entity_id, read_at, created_at
         FROM notifications
        WHERE user_id = :userId AND (:unread = FALSE OR read_at IS NULL)
        ORDER BY created_at DESC, id
        LIMIT :limit OFFSET :offset`,
      {
        replacements: {
          userId,
          unread: q.unread === 'true',
          limit: q.pageSize,
          offset: (q.page - 1) * q.pageSize,
        },
        type: QueryTypes.SELECT,
      },
    );
    paged(
      res,
      rows.map((r) => ({
        id: r.id,
        type: r.type,
        title: r.title,
        body: r.body,
        link: r.link,
        entity: r.entity_type ? { type: r.entity_type, id: r.entity_id } : null,
        read: !!r.read_at,
        createdAt: r.created_at,
      })),
      Number(rows[0]?.total ?? 0),
      q,
      { unread: await unreadCount(userId) },
    );
  }),
);

router.get(
  '/unread-count',
  route(async (req, res) => ok(res, { unread: await unreadCount(getAuth(req).userId) })),
);

router.post(
  '/read-all',
  route(async (req, res) => {
    const { userId } = getAuth(req);
    await sequelize.query(`UPDATE notifications SET read_at = NOW() WHERE user_id = :userId AND read_at IS NULL`, { replacements: { userId } });
    ok(res, { unread: 0 });
  }),
);

router.post(
  '/:id/read',
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    const { userId } = getAuth(req);
    const [, count] = await sequelize.query(`UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = :id AND user_id = :userId`, {
      replacements: { id, userId },
      type: QueryTypes.UPDATE,
    });
    if (!count) throw notFound('Notification');
    ok(res, { unread: await unreadCount(userId) });
  }),
);

export default defineModule({ path: '/notifications', router });
