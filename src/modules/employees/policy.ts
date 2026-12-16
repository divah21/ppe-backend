import { ROLES, type AuthContext, type Role } from '../../core/auth';

import { actsOnSection } from '../../core/scope';

export { employeeReadScope, employeeScope, sectionScope, sectionWithinScope } from '../../core/scope';

/** Roles that add, edit and move employees within their scope; admin is implied by requireRole. */
export const EDITOR_ROLES = [ROLES.SECTION_REP, ROLES.DEPARTMENT_REP, ROLES.HOD] as const;

export const canEdit = (auth: AuthContext) =>
  auth.role === ROLES.ADMIN || (EDITOR_ROLES as readonly Role[]).includes(auth.role);

/** Only an admin may deactivate or exit their own employee record. */
export const isOwnRecord = (auth: AuthContext, employeeId: string) => auth.role !== ROLES.ADMIN && auth.employeeId === employeeId;

/** v1 only lets an admin reactivate an employee. */
export const canReactivate = (auth: AuthContext) => auth.role === ROLES.ADMIN;

export type EmployeeAction = 'edit' | 'deactivate' | 'activate' | 'exit';

/**
 * Deactivate suspends; exit records that the person left; activate (admin) brings either back.
 * A section rep reads their whole department but acts only on their own section.
 */
export const allowedActions = (
  auth: AuthContext,
  employee: { id: string; isActive: boolean; exited: boolean; sectionId: string | null }
): EmployeeAction[] => {
  if (!actsOnSection(auth, employee.sectionId)) return [];
  const { isActive, exited } = employee;
  const actions: EmployeeAction[] = [];
  if (canEdit(auth)) {
    actions.push('edit');
    if (!isOwnRecord(auth, employee.id)) {
      if (isActive) actions.push('deactivate');
      if (!exited) actions.push('exit');
    }
  }
  if (!isActive && canReactivate(auth)) actions.push('activate');
  return actions;
};
