import { Op, Sequelize, literal, type WhereOptions } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { scopeOf } from '../../core/scope';

export { employeeScope } from '../../core/scope';

/*
 * v1 stored the creator's section/department on a request (an admin's own section, and department is
 * often null for section reps), so the effective section is the employee's, falling back to the stored
 * one only for visitor requests; the department comes from that section.
 */
const SECTION_SQL = `COALESCE((SELECT e."sectionId" FROM employees e WHERE e.id = "Request"."employee_id"), "Request"."section_id")`;
const DEPARTMENT_SQL = `COALESCE((SELECT s.department_id FROM sections s WHERE s.id = ${SECTION_SQL}), "Request"."department_id")`;

export const inSection = (sectionId: string): WhereOptions => Sequelize.where(literal(SECTION_SQL), Op.eq, sectionId);
export const inDepartment = (departmentId: string): WhereOptions =>
  Sequelize.where(literal(DEPARTMENT_SQL), Op.eq, departmentId);

/** Requests the user may see: whole mine, their department, or their section. */
export const requestScope = (auth: AuthContext): WhereOptions => {
  const scope = scopeOf(auth);
  if (scope.kind === 'mine') return {};
  return scope.kind === 'section' ? inSection(scope.id) : inDepartment(scope.id);
};

