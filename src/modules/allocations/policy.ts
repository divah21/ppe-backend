import { ROLES, type AuthContext } from '../../core/auth';

const ISSUERS = new Set<string>([ROLES.ADMIN, ROLES.STORES]);

/** Stores issue, return and renew PPE (v1 rule). */
export const canIssue = (auth: AuthContext) => ISSUERS.has(auth.role);

/** What Stores may do with an allocation: held PPE is returned or renewed; PPE closed by a move or an exit is only returned. */
export const allowedActions = (auth: AuthContext, status: string) => {
  if (!canIssue(auth)) return [];
  if (status === 'active' || status === 'expired') return ['return', 'renew'];
  // Closed items can still come back to stores late
  return status === 'not-required' || status === 'closed-on-exit' ? ['return'] : [];
};
