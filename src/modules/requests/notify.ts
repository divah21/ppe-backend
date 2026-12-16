import { config } from '../../core/config';
import { QueryTypes } from 'sequelize';
import { models, sequelize, type Row } from '../../core/db';
import { logger } from '../../core/logger';
import { inApp, notify, settleNotices, userIdsForEmployees, userIdsWithRole, type Notice } from '../notifications/store';
import { settingValue } from '../settings/service';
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

const APPROVAL_MAILS = new Set(['hod-review', 'stores-review']);
/** Stages whose approvers get an in-app notice. */
const NOTICED_STAGES = ['pending', 'hod-review', 'stores-review'];

/** Emails after the response is decided, if Admin > Settings allows; a failure is logged and never reaches the caller. */
export const send = (label: string, fn: () => Promise<unknown>) => {
  if (config.env === 'test') return;
  setImmediate(() => {
    (async () => {
      if (!(await settingValue('notifications', 'emailNotifications'))) return;
      if (APPROVAL_MAILS.has(label) && !(await settingValue('notifications', 'approvalRequests'))) return;
      await fn();
    })().catch((err) => logger.error({ err, label }, 'Request notification failed'));
  });
};

/** Writes in-app notices without holding up the response; nothing is looked up while the feature is off. */

const loadRequest = async (id: string) => {
  const r = await models.Request.findByPk(id, {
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
      { model: models.Department, as: 'department', attributes: ['name'] },
      { model: models.Section, as: 'section', attributes: ['name'] },
      { model: models.RequestItem, as: 'items', include: [{ model: models.PPEItem, as: 'ppeItem', attributes: ['name'] }] },
    ],
  });
  // Visitors recorded on the Visitors page keep their name there, not on the request
  if (r?.visitorId && !r.visitorName) {
    const [v] = await sequelize.query<{ name: string }>(`SELECT name FROM visitors WHERE id = :id`, {
      replacements: { id: r.visitorId },
      type: QueryTypes.SELECT,
    });
    r.setDataValue('visitorName', v?.name ?? null);
  }
  return r;
};

const usersWithRole = async (role: string, where: Record<string, unknown> = {}) => {
  const r = await models.Role.findOne({ where: { name: role } });
  if (!r) return [];
  return models.User.findAll({
    where: { roleId: r.id, isActive: true, ...where },
    include: [{ model: models.Employee, as: 'employee', attributes: ['firstName', 'lastName', 'email'] }],
  });
};

/** Who the request is for; bulk requests stock a department store and visitor requests have no employee. */
export const employeeOf = (r: Row) => {
  const e = r.targetEmployee;
  if (e) {
    return {
      firstName: esc(e.firstName),
      lastName: esc(e.lastName),
      worksNumber: esc(e.worksNumber ?? 'N/A'),
      email: (e.email as string | null) ?? null,
      section: esc(e.section?.name ?? 'N/A'),
      department: esc(e.section?.department?.name ?? 'N/A'),
    };
  }
  const department = esc(r.department?.name ?? 'N/A');
  const section = esc(r.section?.name ?? 'N/A');
  if (r.kind === 'DEPARTMENT') {
    return { firstName: department, lastName: 'store', worksNumber: 'Department stock', email: null, section, department };
  }
  const visitor = r.visitorName as string | null | undefined;
  return { firstName: esc(visitor ?? 'Visitor'), lastName: visitor ? '(visitor)' : '', worksNumber: 'Visitor', email: null, section, department };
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

export const notifyRejected = (requestId: string, rejectorId: string, reason: string) => {
  noticeRejected(requestId, rejectorId, reason);
  send('rejected', async () => {
    const r = await loadRequest(requestId);
    const employee = r && employeeOf(r);
    if (!r || !employee?.email) return;
    await mail.sendRequestRejectedEmail(requestFor(r), employee, await actorName(rejectorId), esc(reason));
  });
};

type Outstanding = Array<{ ppeName: string; quantity: number; size: string | null }>;

/** Stores issued: tell the employee (when they have an email) and their section reps, as v1 does. */
export const notifyIssued = (requestId: string, actorId: string, issued: IssuedLine[], outstanding: Outstanding) => {
  noticeIssued(requestId, actorId, issued, outstanding);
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
};

/** The people a request belongs to: who raised it, the employee's own account and their section reps. */
const requestPeople = async (r: Row) => {
  const [own, reps] = await Promise.all([
    userIdsForEmployees([r.employeeId]),
    userIdsWithRole('section-rep', { sectionId: r.targetEmployee?.sectionId ?? r.sectionId ?? null }),
  ]);
  return [r.requestedById as string | null, ...own, ...reps];
};

const whoFor = (r: Row) => {
  if (r.kind === 'DEPARTMENT') return 'the department store';
  if (r.targetEmployee) return `${r.targetEmployee.firstName} ${r.targetEmployee.lastName}`.trim();
  return (r.visitorName as string | null) ?? 'a visitor';
};

const noticeFor = (r: Row, type: string, title: string, body?: string | null): Notice => ({
  type,
  title: `${requestNumber(r.id)}: ${title}`,
  body,
  link: `/v2/requests/${r.id}`,
  entityType: 'request',
  entityId: r.id,
});

const describe = (lines: Array<{ quantity: number; ppeName: string; size?: string | null }>) =>
  lines.map((l) => `${l.quantity} × ${l.ppeName}${l.size ? ` (${l.size})` : ''}`).join(', ');

/** Settled even while in-app notices are off, so none is left unread once switched back on. */
const settleApprovals = (id: string) =>
  settleNotices('request.approval', [id]).catch((err) => logger.error({ err }, 'Settling approval notices failed'));

/** Tells whoever approves the request next, when it has just reached their stage; earlier approval notices are settled. */
export const notifyNextApprovers = (id: string, status: string, actorId: string) => {
  if (status === 'hod-review') notifyHods(id);
  else if (status === 'stores-review') notifyStores(id, actorId);
  void settleApprovals(id).then(() => {
    if (!NOTICED_STAGES.includes(status)) return;
    inApp(async () => {
      const r = await loadRequest(id);
      // Already approved or cancelled again: a notice now would never be settled
      if (!r || r.status !== status) return;
      const departmentId = r.targetEmployee?.section?.departmentId ?? r.departmentId ?? null;
      const approvers =
        status === 'pending'
          ? await userIdsWithRole('section-rep', { sectionId: r.targetEmployee?.sectionId ?? r.sectionId ?? null })
          : status === 'hod-review'
            ? await userIdsWithRole('hod', { departmentId })
            : await userIdsWithRole('stores');
      const title = `${r.isEmergencyVisitor ? 'Emergency: ' : ''}PPE for ${whoFor(r)} needs your approval`;
      await notify(approvers, noticeFor(r, 'request.approval', title, r.comment), actorId);
    });
  });
};

/** Rejected: tell the people the request belongs to. */
const noticeRejected = (id: string, actorId: string, reason: string) => {
  void settleApprovals(id);
  inApp(async () => {
    const r = await loadRequest(id);
    if (r) await notify(await requestPeople(r), noticeFor(r, 'request.rejected', `PPE for ${whoFor(r)} was rejected`, reason), actorId);
  });
};

/** Issued in full or in part, or moved into a department store. */
const noticeIssued = (id: string, actorId: string, issued: IssuedLine[], outstanding: Outstanding) =>
  inApp(async () => {
    const r = await loadRequest(id);
    if (!r || issued.length === 0) return;
    if (r.kind === 'DEPARTMENT') {
      const departmentId = (r.departmentId as string | null) ?? null;
      const keepers = (await Promise.all([userIdsWithRole('hod', { departmentId }), userIdsWithRole('department-rep', { departmentId })])).flat();
      const notice = noticeFor(r, 'request.transferred', 'Stock sent to the department store', describe(issued));
      return notify([r.requestedById, ...keepers], notice, actorId);
    }
    const notice = outstanding.length
      ? noticeFor(r, 'request.partial', `Part of the PPE for ${whoFor(r)} is ready to collect`, `${describe(issued)}. Still to come: ${describe(outstanding)}`)
      : noticeFor(r, 'request.ready', `PPE for ${whoFor(r)} is ready to collect`, describe(issued));
    await notify(await requestPeople(r), notice, actorId);
  });

/** Stores marked lines back-ordered: the people waiting hear what is delayed. */
export const noticeBackOrdered = (id: string, actorId: string, requestItemIds: string[]) =>
  inApp(async () => {
    if (requestItemIds.length === 0) return;
    const r = await loadRequest(id);
    if (!r) return;
    const lines = (r.items as Row[])
      .filter((i) => requestItemIds.includes(i.id))
      .map((i) => `${i.ppeItem?.name ?? 'PPE item'}${i.backOrderNote ? `: ${i.backOrderNote}` : ''}`)
      .join(', ');
    await notify(await requestPeople(r), noticeFor(r, 'request.back-ordered', `Some PPE for ${whoFor(r)} is on back-order`, lines), actorId);
  });
