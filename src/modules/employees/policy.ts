import { ROLES, type AuthContext, type Role } from '../../core/auth';

export { employeeScope, sectionScope, sectionWithinScope } from '../../core/scope';

/** Roles v1 lets add and edit employees; admin is implied by requireRole. */
export const EDITOR_ROLES = [ROLES.SECTION_REP, ROLES.DEPARTMENT_REP] as const;

export const canEdit = (auth: AuthContext) =>
  auth.role === ROLES.ADMIN || (EDITOR_ROLES as readonly Role[]).includes(auth.role);

/** v1 only lets an admin reactivate an employee. */
export const canReactivate = (auth: AuthContext) => auth.role === ROLES.ADMIN;

export type EmployeeAction = 'edit' | 'deactivate' | 'activate' | 'exit';

/** Deactivate suspends; exit records that the person left; activate (admin) brings either back. */
export const allowedActions = (auth: AuthContext, isActive: boolean, exited = false): EmployeeAction[] => {
  const actions: EmployeeAction[] = [];
  if (canEdit(auth)) {
    actions.push('edit');
    if (isActive) actions.push('deactivate');
    if (!exited) actions.push('exit');
  }
  if (!isActive && canReactivate(auth)) actions.push('activate');
  return actions;
};
