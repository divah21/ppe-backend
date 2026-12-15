import { config } from '../../core/config';
import { models, type Row } from '../../core/db';
import { logger } from '../../core/logger';
import type { IssuedLine } from './fulfil';
import { requestNumber } from './service';

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const mail = require('../../../helpers/email_helper') as {
  sendRequestSubmittedToHOD: (request: object, employee: object, hod: object) => Promise<unknown>;
  sendRequestApprovedToStores: (request: object, employee: object, approvedBy: object, storesEmails: string[]) => Promise<unknown>;
  sendPPEReadyForCollection: (request: object, employee: object, allocations: object[]) => Promise<unknown>;
  sendRequestRejectedEmail: (request: object, employee: object, rejectedBy: object, reason: string) => Promise<unknown>;
  sendPartiallyFulfilledEmail: (to: string, request: object, employee: object, allocated: object[], pending: object[]) => Promise<unknown>;
  sendRequestProcessedEmail: (to: string[], request: object, employee: object, allocated: object[], pending: object[]) => Promise<unknown>;
};

// The v1 templates interpolate values into HTML as-is
const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Runs after the response is decided; a mail failure is logged and never reaches the caller. */
const send = (label: string, fn: () => Promise<unknown>) => {
  if (config.env === 'test') return;
  setImmediate(() => {
    fn().catch((err) => logger.error({ err, label }, 'Request notification failed'));
  });
};

const loadRequest = (id: string) =>
  models.Request.findByPk(id, {
    include: [
      {
        model: models.Employee,
        as: 'targetEmployee',
        include: [
          {
            model: models.Section,
            as: 'section',
            include: [{ model: models.Department, as: 'department', attributes: ['id', 'name'] }],
          },
        ],
      },
      { model: models.RequestItem, as: 'items', include: [{ model: models.PPEItem, as: 'ppeItem', attributes: ['name'] }] },
    ],
  });

const usersWithRole = async (role: string, where: Record<string, unknown> = {}) => {
  const r = await models.Role.findOne({ where: { name: role } });
  if (!r) return [];
  return models.User.findAll({
    where: { roleId: r.id, isActive: true, ...where },
    include: [{ model: models.Employee, as: 'employee', attributes: ['firstName', 'lastName', 'email'] }],
  });
};

const employeeOf = (r: Row) => {
  const e = r.targetEmployee;
  return {
    firstName: esc(e?.firstName ?? 'Visitor'),
    lastName: esc(e?.lastName ?? ''),
    worksNumber: esc(e?.worksNumber ?? 'N/A'),
    email: (e?.email as string | null) ?? null,
    section: esc(e?.section?.name ?? 'N/A'),
    department: esc(e?.section?.department?.name ?? 'N/A'),
  };
};

const requestFor = (r: Row) => ({
  id: r.id,
  requestNumber: requestNumber(r.id),
  createdAt: r.createdAt,
  reason: r.comment ? esc(r.comment) : null,
  items: (r.items as Row[]).map((i) => ({ name: esc(i.ppeItem?.name ?? 'PPE item'), quantity: i.quantity, size: esc(i.size ?? '') || null })),
});

const actorName = async (userId: string) => {
  const u = await models.User.findByPk(userId, {
    attributes: ['username'],
    include: [{ model: models.Employee, as: 'employee', attributes: ['firstName', 'lastName'] }],
  });
  return {
    firstName: esc(u?.employee?.firstName ?? u?.username ?? 'Approver'),
    lastName: esc(u?.employee?.lastName ?? ''),
  };
};

/** Section rep approved: tell the department's HODs (v1 sends this on section-rep approval). */
export const notifyHods = (requestId: string) =>
  send('hod-review', async () => {
    const r = await loadRequest(requestId);
    const departmentId = r?.targetEmployee?.section?.departmentId ?? r?.departmentId;
    if (!r || !departmentId) return;
    for (const hod of await usersWithRole('hod', { departmentId })) {
      const email = hod.employee?.email;
      if (!email) continue;
      await mail.sendRequestSubmittedToHOD(requestFor(r), employeeOf(r), {
        firstName: esc(hod.employee?.firstName ?? hod.username),
        lastName: esc(hod.employee?.lastName ?? ''),
        email,
      });
    }
  });

/** HOD approved: tell stores. */
export const notifyStores = (requestId: string, approverId: string) =>
  send('stores-review', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const emails = (await usersWithRole('stores')).map((u) => u.employee?.email as string | undefined).filter((e): e is string => !!e);
    if (emails.length === 0) return;
    await mail.sendRequestApprovedToStores(requestFor(r), employeeOf(r), await actorName(approverId), emails);
  });

export const notifyRejected = (requestId: string, rejectorId: string, reason: string) =>
  send('rejected', async () => {
    const r = await loadRequest(requestId);
    const employee = r && employeeOf(r);
    if (!r || !employee?.email) return;
    await mail.sendRequestRejectedEmail(requestFor(r), employee, await actorName(rejectorId), esc(reason));
  });

type Outstanding = Array<{ ppeName: string; quantity: number; size: string | null }>;

/** Stores issued: tell the employee (when they have an email) and their section reps, as v1 does. */
export const notifyIssued = (requestId: string, issued: IssuedLine[], outstanding: Outstanding) =>
  send('issued', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const employee = employeeOf(r);
    const allocated = issued.map((i) => ({ ppeName: esc(i.ppeName), quantity: i.quantity, size: esc(i.size ?? 'Standard') }));
    const pending = outstanding.map((o) => ({ ppeName: esc(o.ppeName), quantity: o.quantity, size: esc(o.size ?? 'N/A') }));
    const request = requestFor(r);

    // Independent sends: a failed employee mail must not stop the section reps hearing, or the reverse
    await Promise.allSettled([
      (async () => {
        if (!employee.email) return;
        if (pending.length === 0) await mail.sendPPEReadyForCollection(request, employee, allocated);
        else await mail.sendPartiallyFulfilledEmail(employee.email, request, employee, allocated, pending);
      })(),
      (async () => {
        const sectionId = r.targetEmployee?.sectionId ?? r.sectionId;
        if (!sectionId) return;
        const emails = (await usersWithRole('section-rep', { sectionId }))
          .map((u) => u.employee?.email as string | undefined)
          .filter((e): e is string => !!e);
        if (emails.length === 0) return;
        await mail.sendRequestProcessedEmail([...new Set(emails)], request, employee, allocated, pending);
      })(),
    ]).then((results) => {
      for (const res of results) if (res.status === 'rejected') logger.error({ err: res.reason, label: 'issued' }, 'Request notification failed');
    });
  });

/** Emails whoever approves the request next, when it has just reached their stage. */
export const notifyNextApprovers = (id: string, status: string, actorId: string) => {
  if (status === 'hod-review') notifyHods(id);
  if (status === 'stores-review') notifyStores(id, actorId);
};
