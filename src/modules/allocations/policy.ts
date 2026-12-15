import { ROLES, type AuthContext } from '../../core/auth';

const ISSUERS = new Set<string>([ROLES.ADMIN, ROLES.STORES]);

/** Stores issue, return and renew PPE (v1 rule). */
export const canIssue = (auth: AuthContext) => ISSUERS.has(auth.role);

export const allowedActions = (auth: AuthContext, status: string) =>
  canIssue(auth) && (status === 'active' || status === 'expired') ? ['return', 'renew'] : [];
