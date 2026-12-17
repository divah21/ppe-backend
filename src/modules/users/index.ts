import { Router, type Response } from 'express';
import { audit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { revokeUserSessions } from '../../core/sessions';
import { conflict } from '../../core/errors';
import { logger } from '../../core/logger';
import { deliverAccess, setTemporary, type Access } from './access';
import { deleteUser, userSummary } from './admin';
import { createUserBody, employeeOptionsQuery, resetPasswordBody, updateUserBody, userListQuery } from './schemas';
import {
  createUser,
  employeeOptions,
  getUser,
  listUsers,
  resetTarget,
  resetTwoFactor,
  sectionOptions,
  updateUser,
} from './service';

const router = Router();
router.use(authenticate, requireRole(ROLES.ADMIN));

// Responses carrying a temporary password must not be cached anywhere
const noStore = (res: Response) => res.set('Cache-Control', 'no-store');

/** The audit entry for how access was given; never the password or the link. */
const accessMeta = (access: Access) =>
  access.method === 'link'
    ? { method: 'link', purpose: access.purpose, expiresAt: access.expiresAt }
    : { method: 'temporary', reason: access.reason };

/** `temporaryPassword` stays at the top level for clients that read it there. */
const withAccess = <T extends object>(body: T, access: Access) => ({
  ...body,
  access: access.method === 'link' ? access : { method: access.method, reason: access.reason },
  ...(access.method === 'temporary' ? { temporaryPassword: access.temporaryPassword } : {}),
});

router.get(
  '/',
  route(async (req, res) => {
    const q = parse(userListQuery, req.query);
    const { rows, count } = await listUsers(q);
    return paged(res, rows, count, q);
  })
);

router.get('/summary', route(async (_req, res) => ok(res, await userSummary())));

router.get(
  '/employee-options',
  route(async (req, res) => ok(res, await employeeOptions(parse(employeeOptionsQuery, req.query).q)))
);

router.get(
  '/section-options',
  route(async (_req, res) => ok(res, await sectionOptions()))
);

router.get(
  '/:id',
  route(async (req, res) => ok(res, await getUser(parse(uuidParam, req.params).id)))
);

router.post(
  '/',
  route(async (req, res) => {
    const user = await createUser(parse(createUserBody, req.body));
    // The account exists now; if the link cannot be issued, the admin still gets a way in for them
    const access = await deliverAccess(getAuth(req), user.id, 'invite').catch((err) => {
      logger.error({ err, userId: user.id }, 'Could not send the account invite');
      return setTemporary(user.id, 'sendFailed');
    });
    await audit(req, 'CREATE', 'User', user.id, { username: user.username, access: accessMeta(access) });
    return ok(noStore(res), withAccess(await getUser(user.id), access), 201);
  })
);

router.put(
  '/:id',
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    return ok(res, await updateUser(getAuth(req), id, parse(updateUserBody, req.body)));
  })
);

router.post(
  '/:id/reset-password',
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    const { method } = parse(resetPasswordBody, req.body ?? {});
    const auth = getAuth(req);
    const { user, invited } = await resetTarget(auth, id);
    // Someone still waiting on their invite gets a fresh invite rather than a reset
    const access = await deliverAccess(auth, id, invited ? 'invite' : 'reset', { temporary: method === 'temporary' });
    await revokeUserSessions(id);
    await audit(req, 'RESET', 'User', id, { action: 'admin_password_reset', access: accessMeta(access) });
    return ok(noStore(res), withAccess({ id, username: user.username, mustChangePassword: true }, access));
  })
);

router.post(
  '/:id/invite',
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    const user = await getUser(id);
    // Waiting on an invite, or holding a temporary password they have never used
    if (!user.invite && !(user.mustChangePassword && !user.lastLogin)) {
      throw conflict('This person has already set up their account. Use Reset password instead.');
    }
    const access = await deliverAccess(getAuth(req), id, 'invite', { fallback: false });
    await audit(req, 'INVITE_SENT', 'User', id, { access: accessMeta(access) });
    return ok(res, withAccess(await getUser(id), access));
  })
);

router.post(
  '/:id/reset-two-factor',
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    const user = await resetTwoFactor(getAuth(req), id);
    await audit(req, 'MFA_RESET', 'User', id);
    return ok(res, user);
  })
);

router.delete(
  '/:id',
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    await deleteUser(getAuth(req), id);
    await audit(req, 'DELETE', 'User', id);
    res.status(204).end();
  })
);

export default defineModule({ path: '/users', router });
