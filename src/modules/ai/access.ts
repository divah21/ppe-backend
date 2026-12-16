import type { RequestHandler } from 'express';
import { AI_ROLES, authenticate, getAuth, requireRole, type AuthContext } from '../../core/auth';
import { forbidden } from '../../core/errors';
import { requireFeature } from '../../core/features';

/** Who may use Ask PPE: an eligible role that an admin has switched it on for */
export const canUseAi = (auth: AuthContext) => !!auth.user.aiEnabled && AI_ROLES.includes(auth.role);

export const aiUser: RequestHandler = (req, _res, next) =>
  next(canUseAi(getAuth(req)) ? undefined : forbidden('An admin has not switched the AI assistant on for you'));

/** Signed in with an eligible role, and the assistant switched on for the site */
export const aiRoles: RequestHandler[] = [authenticate, requireFeature('aiAssistant'), requireRole(...AI_ROLES)];
/** ...and switched on for this person */
export const requireAiUser: RequestHandler[] = [...aiRoles, aiUser];
