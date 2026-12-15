import type { AuthContext } from '../../core/auth';
import { forbidden } from '../../core/errors';
import { NO_MATCH as NO_ID, scopeOf, seesWholeMine } from '../../core/scope';

export { NO_ID, seesWholeMine };

/**
 * The department a finance read is limited to: null for whole-mine roles, the user's own
 * department for HODs and department reps. Other roles have no finance access.
 */
export const departmentScope = (auth: AuthContext): string | null => {
  const scope = scopeOf(auth);
  if (scope.kind === 'mine') return null;
  if (scope.kind === 'department') return scope.id;
  throw forbidden();
};

/** A requested department filter, narrowed so it never widens the user's scope. */
export const effectiveDepartment = (auth: AuthContext, requested?: string) => {
  const scoped = departmentScope(auth);
  if (scoped === null) return requested ?? null;
  return requested && requested !== scoped ? NO_ID : scoped;
};
