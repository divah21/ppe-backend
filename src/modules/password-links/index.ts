import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { audit, skipAudit } from '../../core/audit';
import { inTransaction, models } from '../../core/db';
import { badRequest } from '../../core/errors';
import { ok, parse, route } from '../../core/http';
import { defineModule } from '../../core/module';
import { consumePasswordToken, findPasswordToken, revokePasswordTokens } from '../../core/password-tokens';
import { revokeUserSessions } from '../../core/sessions';
import { newPasswordField } from '../auth/schemas';

/*
 * Public endpoints behind the emailed set-password link. Every failure gives the same answer, so
 * the endpoints say nothing about whether a link ever existed, was used or has expired.
 */

const router = Router();

const INVALID = 'This link is invalid or has expired. Ask your administrator for a new one.';
const invalidLink = () => badRequest(INVALID, { link: 'invalid' });

const limiter = (name: string, max: number) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req: Request) => `v2-password-link-${name}:${req.ip}`,
    handler: (_req: Request, res: Response) =>
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again in 15 minutes.' } }),
  });

const token = z.string().trim().min(20).max(100);

router.post(
  '/inspect',
  limiter('inspect', 30),
  route(async (req, res) => {
    skipAudit(req);
    const parsed = z.object({ token }).safeParse(req.body);
    const found = parsed.success ? await findPasswordToken(parsed.data.token) : null;
    const user = found
      ? await models.User.findByPk(found.user_id, {
          attributes: ['id', 'username', 'isActive'],
          include: [{ model: models.Employee, as: 'employee', attributes: ['firstName'] }],
        })
      : null;
    if (!found || !user?.isActive) throw invalidLink();
    return ok(res, {
      firstName: (user.employee?.firstName as string | undefined) ?? null,
      username: user.username as string,
      purpose: found.purpose,
      expiresAt: found.expires_at,
    });
  })
);

router.post(
  '/redeem',
  limiter('redeem', 20),
  route(async (req, res) => {
    skipAudit(req);
    const link = token.safeParse(req.body?.token);
    if (!link.success) throw invalidLink();
    const { newPassword } = z.object({ newPassword: newPasswordField }).parse(req.body);

    const owner = await findPasswordToken(link.data);
    if (!owner) throw invalidLink();
    const result = await inTransaction(async (t) => {
      // The user row is locked before the token, the same order as sending a link, so the two cannot deadlock
      const user = await models.User.findByPk(owner.user_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!user?.isActive) throw invalidLink();
      const used = await consumePasswordToken(link.data, t);
      if (!used || used.user_id !== user.id) throw invalidLink();
      await user.update({ passwordHash: newPassword, mustChangePassword: false }, { transaction: t });
      await revokePasswordTokens(user.id, t);
      return { userId: user.id as string, username: user.username as string, purpose: used.purpose };
    });

    // Any session from before, including one opened with an old password, must sign in again
    await revokeUserSessions(result.userId);
    await audit(req, 'PASSWORD_SET', 'User', result.userId, { via: `${result.purpose}_link` }, result.userId);
    return ok(res, { username: result.username });
  })
);

export default defineModule({ path: '/auth/password-links', router });
