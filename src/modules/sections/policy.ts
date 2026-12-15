import { ROLES } from '../../core/auth';

export { sectionScope } from '../../core/scope';

export const NO_ID = '00000000-0000-0000-0000-000000000000';
export const WHOLE_MINE = new Set<string>([ROLES.ADMIN, ROLES.SHEQ, ROLES.STORES]);
export const DEPARTMENT_BOUND = new Set<string>([ROLES.HOD, ROLES.DEPARTMENT_REP]);

