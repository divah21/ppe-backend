import { Op, literal, type WhereOptions } from 'sequelize';
import { ROLES, type AuthContext } from './auth';
import { sequelize } from './db';

/** An id that matches no row, for a department or section role without one. */
export const NO_MATCH = '00000000-0000-0000-0000-000000000000';

export type Scope = { kind: 'mine' } | { kind: 'department'; id: string } | { kind: 'section'; id: string };

/**
 * The slice of the mine a user may see: admin, SHEQ and stores the whole mine, HOD and department
 * reps their department, section reps their section. A department or section role without one
 * sees nothing, and so does any role this list does not know (fail closed).
 */
export const scopeOf = (auth: AuthContext): Scope => {
  switch (auth.role) {
    case ROLES.ADMIN:
    case ROLES.SHEQ:
    case ROLES.STORES:
      return { kind: 'mine' };
    case ROLES.HOD:
    case ROLES.DEPARTMENT_REP:
      return { kind: 'department', id: auth.departmentId ?? NO_MATCH };
    case ROLES.SECTION_REP:
      return { kind: 'section', id: auth.sectionId ?? NO_MATCH };
    default:
      return { kind: 'section', id: NO_MATCH };
  }
};

export const seesWholeMine = (auth: AuthContext) => scopeOf(auth).kind === 'mine';

/**
 * SQL condition limiting rows to the scope, given the expressions holding a row's section and
 * department ids. Bind the result's replacements alongside the query's own.
 */
export const scopeSql = (scope: Scope, sectionExpr: string, departmentExpr: string) => {
  if (scope.kind === 'mine') return { sql: 'TRUE', replacements: {} };
  const expr = scope.kind === 'section' ? sectionExpr : departmentExpr;
  return { sql: `${expr} = :scopeId`, replacements: { scopeId: scope.id } };
};

/**
 * Narrows a scope with optional department / section filters. Filters never widen it: a filter
 * outside the scope yields a condition that matches nothing.
 */
export const filterSql = (
  scope: Scope,
  filters: { departmentId?: string; sectionId?: string },
  sectionExpr: string,
  departmentExpr: string
) => {
  const base = scopeSql(scope, sectionExpr, departmentExpr);
  const parts = [base.sql];
  const replacements: Record<string, unknown> = { ...base.replacements };
  if (filters.departmentId) {
    parts.push(`${departmentExpr} = :filterDepartmentId`);
    replacements.filterDepartmentId = filters.departmentId;
  }
  if (filters.sectionId) {
    parts.push(`${sectionExpr} = :filterSectionId`);
    replacements.filterSectionId = filters.sectionId;
  }
  return { sql: parts.join(' AND '), replacements };
};

/** Employees (camelCase `sectionId`) the user may see. */
export const employeeScope = (auth: AuthContext): WhereOptions => {
  const scope = scopeOf(auth);
  if (scope.kind === 'mine') return {};
  if (scope.kind === 'section') return { sectionId: scope.id };
  return {
    sectionId: { [Op.in]: literal(`(SELECT s.id FROM sections s WHERE s.department_id = ${sequelize.escape(scope.id)})`) },
  };
};

/**
 * Employees the user may look at. A section rep reads their whole department but acts only on
 * their own section, which employeeScope still enforces.
 */
export const employeeReadScope = (auth: AuthContext): WhereOptions => {
  if (auth.role !== ROLES.SECTION_REP || !auth.sectionId) return employeeScope(auth);
  const own = sequelize.escape(auth.sectionId);
  return {
    sectionId: {
      [Op.in]: literal(`(SELECT s.id FROM sections s WHERE s.id = ${own} OR s.department_id = (SELECT department_id FROM sections WHERE id = ${own}))`),
    },
  };
};

/** Whether the user may act on an employee in this section, not only read them. */
export const actsOnSection = (auth: AuthContext, sectionId: string | null) => auth.role !== ROLES.SECTION_REP || sectionId === auth.sectionId;

/** Sections (rows of the sections table) the user may see. */
export const sectionScope = (auth: AuthContext): WhereOptions => {
  const scope = scopeOf(auth);
  if (scope.kind === 'mine') return {};
  return scope.kind === 'section' ? { id: scope.id } : { departmentId: scope.id };
};

/** Whether a section lies inside the user's scope. */
export const sectionWithinScope = (auth: AuthContext, section: { id: string; departmentId: string | null }) => {
  const scope = scopeOf(auth);
  return scope.kind === 'mine' || (scope.kind === 'section' ? section.id : section.departmentId) === scope.id;
};
