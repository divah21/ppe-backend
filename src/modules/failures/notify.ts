import { ROLES } from '../../core/auth';
import { models } from '../../core/db';
import { inApp, notify, userIdsForEmployees, userIdsWithRole, type Notice } from '../notifications/store';

const load = (id: string) =>
  models.FailureReport.findByPk(id, {
    attributes: ['id', 'employeeId'],
    include: [
      { model: models.Employee, as: 'employee', attributes: ['firstName', 'lastName', 'sectionId'] },
      { model: models.PPEItem, as: 'ppeItem', attributes: ['name'] },
    ],
  });

type Report = NonNullable<Awaited<ReturnType<typeof load>>>;

const noticeFor = (r: Report, type: string, title: string, body?: string | null): Notice => ({
  type,
  title,
  body,
  link: `/v2/failures/${r.id}`,
  entityType: 'FailureReport',
  entityId: r.id,
});

const what = (r: Report) => `${r.ppeItem?.name ?? 'PPE'} for ${`${r.employee?.firstName ?? ''} ${r.employee?.lastName ?? ''}`.trim() || 'an employee'}`;

/** The employee's own account and their section rep, since reports do not record who filed them. */
const ownersOf = async (r: Report) =>
  (await Promise.all([userIdsForEmployees([r.employeeId]), userIdsWithRole(ROLES.SECTION_REP, { sectionId: r.employee?.sectionId ?? null })])).flat();

const send = (id: string, actorId: string, build: (r: Report) => Promise<[Array<string | null | undefined>, Notice]>) =>
  inApp(async () => {
    const r = await load(id);
    if (!r) return;
    const [to, notice] = await build(r);
    await notify(to, notice, actorId);
  });

export const noticeFailureReported = (id: string, actorId: string) =>
  send(id, actorId, async (r) => [await userIdsWithRole(ROLES.SHEQ), noticeFor(r, 'failure.reported', `Failure reported: ${what(r)}`, 'Waiting for SHEQ review.')]);

export const noticeFailureReviewed = (id: string, actorId: string, approved: boolean, comment?: string | null) =>
  send(id, actorId, async (r) =>
    approved
      ? [(await Promise.all([userIdsWithRole(ROLES.STORES), ownersOf(r)])).flat(), noticeFor(r, 'failure.approved', `Replacement approved: ${what(r)}`, comment)]
      : [await ownersOf(r), noticeFor(r, 'failure.rejected', `Failure report not approved: ${what(r)}`, comment)]
  );

export const noticeFailureReplaced = (id: string, actorId: string) =>
  send(id, actorId, async (r) => [await ownersOf(r), noticeFor(r, 'failure.replaced', `Replacement issued: ${what(r)}`, 'Collect it from Stores.')]);
