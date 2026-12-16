import { Op, QueryTypes, type Transaction } from 'sequelize';
import { ROLES, type AuthContext } from '../../core/auth';
import { inTransaction, models, sequelize } from '../../core/db';
import { conflict, fieldError, forbidden, notFound } from '../../core/errors';
import { actsOnSection, employeeReadScope } from '../../core/scope';
import { inApp, notify, userIdsWithRole } from '../notifications/store';
import { send } from '../requests/notify';
import type { MoveDecision, MoveInput, MoveListQuery } from './schemas';
import { findEmployee, findInScope, noticeArrival } from './service';
import { placementOf, recordTransfer } from './transfer';

const mail = require('../../../helpers/email_helper') as {
  sendTemplatedEmail: (to: string[], subject: string, title: string, content: string, url: string, action: string, type: string) => Promise<unknown>;
  escapeHtml: (v: unknown) => string;
  FRONTEND_URL: string;
};

/*
 * A move into another department is asked for by someone who manages the employee now, and takes
 * effect only when the receiving department's HOD, or an admin, accepts it.
 */

/** Who may ask: the people who manage the employee today (admins move people directly) */
export const MOVE_ASKERS = [ROLES.SECTION_REP, ROLES.DEPARTMENT_REP, ROLES.HOD] as const;

const PAGE_LINK = '/v2/employees/moves';

type MoveRow = {
  id: string;
  employee_id: string;
  first_name: string;
  last_name: string;
  works_number: string;
  from_section_id: string | null;
  from_section: string | null;
  from_department: string | null;
  to_section_id: string;
  to_section: string;
  to_department_id: string | null;
  to_department: string | null;
  to_job_title_id: string | null;
  to_job_title: string | null;
  note: string | null;
  status: 'pending' | 'accepted' | 'declined' | 'cancelled';
  requested_by_id: string | null;
  requested_by: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  created_at: Date;
};

const SELECT = `
  SELECT m.id, m.employee_id, e."firstName" AS first_name, e."lastName" AS last_name, e."worksNumber" AS works_number,
         m.from_section_id, fs.name AS from_section, fd.name AS from_department,
         m.to_section_id, ts.name AS to_section, m.to_department_id, td.name AS to_department,
         m.to_job_title_id, j.name AS to_job_title, m.note, m.status,
         m.requested_by_id, ru.username AS requested_by, du.username AS decided_by, m.decided_at, m.decision_note, m.created_at
    FROM move_requests m
    JOIN employees e ON e.id = m.employee_id
    LEFT JOIN sections fs ON fs.id = m.from_section_id
    LEFT JOIN departments fd ON fd.id = fs.department_id
    JOIN sections ts ON ts.id = m.to_section_id
    LEFT JOIN departments td ON td.id = m.to_department_id
    LEFT JOIN job_titles j ON j.id = m.to_job_title_id
    LEFT JOIN users ru ON ru.id = m.requested_by_id
    LEFT JOIN users du ON du.id = m.decided_by_id`;
/** The receiving HOD and admins decide; the person who asked can withdraw */
const canDecide = (auth: AuthContext, m: Pick<MoveRow, 'to_department_id'>) =>
  auth.role === ROLES.ADMIN || (auth.role === ROLES.HOD && !!auth.departmentId && auth.departmentId === m.to_department_id);
const canCancel = (auth: AuthContext, m: Pick<MoveRow, 'requested_by_id'>) => auth.role === ROLES.ADMIN || m.requested_by_id === auth.userId;

const toMove = (auth: AuthContext, m: MoveRow) => ({
  id: m.id,
  employee: { id: m.employee_id, firstName: m.first_name, lastName: m.last_name, worksNumber: m.works_number },
  from: { section: m.from_section, department: m.from_department },
  to: { sectionId: m.to_section_id, section: m.to_section, department: m.to_department, jobTitle: m.to_job_title },
  note: m.note,
  status: m.status,
  requestedBy: m.requested_by,
  decidedBy: m.decided_by,
  decidedAt: m.decided_at,
  decisionNote: m.decision_note,
  createdAt: m.created_at,
  canDecide: m.status === 'pending' && canDecide(auth, m),
  canCancel: m.status === 'pending' && canCancel(auth, m),
});

const loadMove = async (id: string, t?: Transaction) => {
  const [row] = await sequelize.query<MoveRow>(`${SELECT} WHERE m.id = :id${t ? ' FOR UPDATE OF m' : ''}`, {
    replacements: { id },
    type: QueryTypes.SELECT,
    transaction: t,
  });
  if (!row) throw notFound('Move request');
  return row;
};

const assertJobTitleIn = async (jobTitleId: string | null | undefined, sectionId: string, t: Transaction) => {
  if (!jobTitleId) return;
  const jobTitle = await models.JobTitle.findByPk(jobTitleId, { attributes: ['sectionId', 'isActive'], transaction: t });
  if (!jobTitle || jobTitle.sectionId !== sectionId || jobTitle.isActive === false) throw fieldError('jobTitleId', 'Choose a job title from the new section');
};

/* ---------------------------------------------------------------- alerts */

const emailsOf = async (userIds: string[]) => {
  const rows = await sequelize.query<{ email: string }>(
    `SELECT DISTINCT e.email FROM users u JOIN employees e ON e.id = u.employee_id
      WHERE u.id IN (:userIds) AND u.is_active AND COALESCE(e.email, '') <> ''`,
    { replacements: { userIds }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => r.email);
};

/** In-app notice plus an email (which follows Admin > Settings and each person's mutes), both after the response */
const alert = (userIds: Array<string | null>, actorId: string, moveId: string, type: string, title: string, body: string) => {
  const ids = userIds.filter((id): id is string => !!id && id !== actorId);
  if (!ids.length) return;
  inApp(() => notify(ids, { type, title, body, link: PAGE_LINK, entityType: 'MoveRequest', entityId: moveId }, actorId));
  send('employee-move', async () => {
    const to = await emailsOf(ids);
    if (to.length) await mail.sendTemplatedEmail(to, title, mail.escapeHtml(title), `<p>${mail.escapeHtml(body)}</p>`, `${mail.FRONTEND_URL}${PAGE_LINK}`, 'Open moves', 'EMPLOYEE_MOVE');
  });
};

const who = (m: MoveRow) => `${m.first_name} ${m.last_name} (${m.works_number})`;

/** The receiving department's HODs; admins when it has none, so a request never goes unseen */
const deciders = async (departmentId: string | null) => {
  const hods = departmentId ? await userIdsWithRole(ROLES.HOD, { departmentId }) : [];
  return hods.length ? hods : userIdsWithRole(ROLES.ADMIN);
};

/* ---------------------------------------------------------------- actions */

export const askToMove = async (auth: AuthContext, employeeId: string, input: MoveInput) => {
  if (auth.role === ROLES.ADMIN) throw forbidden('Admins move employees directly from the employee form');
  const id = await inTransaction(async (t) => {
    const employee = await findInScope(auth, employeeId, t);
    if (!actsOnSection(auth, employee.sectionId as string | null)) throw forbidden('You can only move employees in your own section');
    if (employee.employmentStatus === 'EXITED') throw conflict('This employee has left; rehire them first');
    const [to, from] = await Promise.all([
      models.Section.findByPk(input.sectionId, { attributes: ['id', 'departmentId', 'isActive'], transaction: t }),
      models.Section.findByPk(employee.sectionId as string, { attributes: ['id', 'departmentId'], transaction: t }),
    ]);
    if (!to || to.isActive === false) throw fieldError('sectionId', 'This section is no longer in use');
    if (to.departmentId === from?.departmentId) throw fieldError('sectionId', 'Moves within the department are made from the employee form');
    await assertJobTitleIn(input.jobTitleId, to.id as string, t);
    const [row] = await sequelize.query<{ id: string }>(
      `INSERT INTO move_requests (employee_id, from_section_id, to_section_id, to_department_id, to_job_title_id, note, requested_by_id)
       VALUES (:employeeId, :fromSection, :toSection, :toDepartment, :jobTitle, :note, :userId)
       ON CONFLICT (employee_id) WHERE status = 'pending' DO NOTHING
       RETURNING id`,
      {
        replacements: {
          employeeId,
          fromSection: employee.sectionId ?? null,
          toSection: to.id,
          toDepartment: to.departmentId ?? null,
          jobTitle: input.jobTitleId ?? null,
          note: input.note ?? null,
          userId: auth.userId,
        },
        type: QueryTypes.SELECT,
        transaction: t,
      }
    );
    if (!row) throw conflict('A move for this employee is already waiting to be accepted');
    return row.id;
  });
  const move = await loadMove(id);
  alert(
    await deciders(move.to_department_id),
    auth.userId,
    id,
    'employee.move-requested',
    `Move into ${move.to_department ?? 'your department'} to accept: ${move.first_name} ${move.last_name}`,
    `${who(move)} from ${move.from_section ?? 'their section'} to ${move.to_section}.${move.note ? ` Note: ${move.note}` : ''}`
  );
  return toMove(auth, move);
};

export const listMoves = async (auth: AuthContext, q: MoveListQuery) => {
  // Admins see all; an HOD sees moves into their department; everyone sees the ones they asked for
  // Anyone who can see the employee sees their moves, so a pending one is never hidden from the page
  const seesEmployee =
    !!q.employeeId && (await models.Employee.count({ where: { [Op.and]: [employeeReadScope(auth), { id: q.employeeId }] } })) > 0;
  const where = ['(:all OR m.requested_by_id = :userId OR m.to_department_id = :department)'];
  if (q.status !== 'all') where.push('m.status = :status');
  if (q.employeeId) where.push('m.employee_id = :employeeId');
  const rows = await sequelize.query<MoveRow>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY m.status = 'pending' DESC, m.created_at DESC LIMIT 100`, {
    replacements: {
      all: auth.role === ROLES.ADMIN || seesEmployee,
      userId: auth.userId,
      department: auth.role === ROLES.HOD ? (auth.departmentId ?? null) : null,
      status: q.status,
      employeeId: q.employeeId ?? null,
    },
    type: QueryTypes.SELECT,
  });
  return rows.map((m) => toMove(auth, m));
};

/** Locks a pending move, checks who may decide it, runs the action and records the outcome */
const decide = async <T>(
  auth: AuthContext,
  id: string,
  status: 'accepted' | 'declined' | 'cancelled',
  input: MoveDecision,
  apply?: (move: MoveRow, t: Transaction) => Promise<T>
) => {
  const done = await inTransaction(async (t) => {
    const move = await loadMove(id, t);
    if (status === 'cancelled' ? !canCancel(auth, move) : !canDecide(auth, move)) {
      throw forbidden(status === 'cancelled' ? 'Only the person who asked can withdraw this move' : 'Only the receiving HOD or an admin can decide this move');
    }
    if (move.status !== 'pending') throw conflict('This move has already been decided');
    const result = apply ? await apply(move, t) : undefined;
    await sequelize.query(
      `UPDATE move_requests SET status = :status, decided_by_id = :userId, decided_at = NOW(), decision_note = :note WHERE id = :id`,
      { replacements: { id, status, userId: auth.userId, note: input.note ?? null }, transaction: t }
    );
    return { move, result };
  });
  return { ...done, saved: toMove(auth, await loadMove(id)) };
};

export const acceptMove = async (auth: AuthContext, id: string, input: MoveDecision) => {
  const { move, result: transfer, saved } = await decide(auth, id, 'accepted', input, async (m, t) => {
    const jobTitleId = input.jobTitleId ?? m.to_job_title_id;
    const [employee] = await Promise.all([findEmployee({}, m.employee_id, t), assertJobTitleIn(jobTitleId, m.to_section_id, t)]);
    if (employee.employmentStatus === 'EXITED') throw conflict('This employee has left since the move was asked for');
    // Asked for from where they were then; a move made since would otherwise be undone
    if (employee.sectionId !== m.from_section_id) throw conflict('This employee has moved since the move was asked for. Ask again from their new section.');
    const section = await models.Section.findByPk(m.to_section_id, { attributes: ['isActive'], transaction: t });
    if (!section || section.isActive === false) throw conflict('The new section is no longer in use');
    const from = placementOf(employee);
    const costCentre = employee.costCenterId
      ? await models.CostCenter.findByPk(employee.costCenterId as string, { attributes: ['departmentId'], transaction: t })
      : null;
    await employee.update(
      {
        sectionId: m.to_section_id,
        jobTitleId: jobTitleId ?? null,
        ...(jobTitleId ? { jobTitle: null } : {}),
        // A cost centre belongs to a department, so it does not come along
        ...(costCentre?.departmentId && costCentre.departmentId !== m.to_department_id ? { costCenterId: null } : {}),
      },
      { transaction: t }
    );
    if (jobTitleId !== m.to_job_title_id) {
      await sequelize.query(`UPDATE move_requests SET to_job_title_id = :jobTitleId WHERE id = :id`, { replacements: { id, jobTitleId }, transaction: t });
    }
    const departments = new Map([[m.to_section_id, m.to_department_id]]);
    return recordTransfer(t, m.employee_id, from, placementOf(employee), { actorId: auth.userId, departments });
  });
  inApp(() =>
    noticeArrival(auth.userId, {
      id: move.employee_id,
      firstName: move.first_name,
      lastName: move.last_name,
      worksNumber: move.works_number,
      department: move.to_department_id ? { id: move.to_department_id, name: move.to_department ?? '' } : null,
      section: { name: move.to_section },
    })
  );
  alert(
    [move.requested_by_id],
    auth.userId,
    id,
    'employee.move-accepted',
    `Move accepted: ${move.first_name} ${move.last_name}`,
    `${who(move)} is now in ${move.to_section}${move.to_department ? `, ${move.to_department}` : ''}.`
  );
  return { move: saved, transfer };
};

export const declineMove = async (auth: AuthContext, id: string, input: MoveDecision) => {
  const { move, saved } = await decide(auth, id, 'declined', input);
  alert(
    [move.requested_by_id],
    auth.userId,
    id,
    'employee.move-declined',
    `Move declined: ${move.first_name} ${move.last_name}`,
    `The move of ${who(move)} to ${move.to_section} was declined.${input.note ? ` Reason: ${input.note}` : ''}`
  );
  return saved;
};

export const cancelMove = async (auth: AuthContext, id: string) => (await decide(auth, id, 'cancelled', { jobTitleId: null })).saved;


/** Sections in other departments, with their job titles, for choosing where to move someone */
export const moveTargets = async (auth: AuthContext) => {
  const own = auth.departmentId ?? null;
  const rows = await sequelize.query<{ id: string; name: string; department_id: string | null; department: string | null; job_titles: Array<{ id: string; name: string }> | null }>(
    `SELECT s.id, s.name, s.department_id, d.name AS department,
            (SELECT json_agg(json_build_object('id', j.id, 'name', j.name) ORDER BY j.name) FROM job_titles j WHERE j."sectionId" = s.id AND COALESCE(j."isActive", TRUE)) AS job_titles
       FROM sections s LEFT JOIN departments d ON d.id = s.department_id
      WHERE s.department_id IS DISTINCT FROM :own AND COALESCE(s.is_active, TRUE)
      ORDER BY d.name, s.name`,
    { replacements: { own }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => ({ id: r.id, name: r.name, departmentId: r.department_id, department: r.department, jobTitles: r.job_titles ?? [] }));
};
