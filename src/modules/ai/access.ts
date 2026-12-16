import type { RequestHandler } from 'express';
import { authenticate, getAuth, ROLES, type AuthContext } from '../../core/auth';
import { forbidden } from '../../core/errors';
import { requireFeature } from '../../core/features';

/** Who may use Abi: admins always, anyone else an admin has switched it on for; each role only reaches its own data */
export const canUseAi = (auth: Pick<AuthContext, 'role' | 'user'>) => auth.role === ROLES.ADMIN || !!auth.user.aiEnabled;

export const aiUser: RequestHandler = (req, _res, next) =>
  next(canUseAi(getAuth(req)) ? undefined : forbidden('An admin has not switched Abi on for you'));

/** Signed in, with the assistant switched on for the site */
export const aiSite: RequestHandler[] = [authenticate, requireFeature('aiAssistant')];
/** ...and switched on for this person */
export const requireAiUser: RequestHandler[] = [...aiSite, aiUser];
