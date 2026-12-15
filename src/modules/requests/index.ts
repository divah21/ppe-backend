import { Router } from 'express';
import { audit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { employeeEligibility, requestCatalogue, searchEmployees } from './eligibility';
import { fulfilRequest, setBackOrders, stockOptions, substituteOptions } from './fulfil';
import { fulfilmentQueue } from './queue';
import { noticeBackOrdered, notifyIssued, notifyNextApprovers, notifyRejected } from './notify';
import {
  approveBody,
  cancelBody,
  createRequestBody,
  employeeIdParam,
  employeeSearchQuery,
  backOrderBody,
  fulfilBody,
  queueQuery,
  rejectBody,
  requestCountsQuery,
  requestListQuery,
  substituteQuery,
} from './schemas';
import {
  approveRequest,
  cancelRequest,
  countRequests,
  createRequest,
  getRequest,
  listRequests,
  rejectRequest,
  requestSummary,
} from './service';

const router = Router();
router.use(authenticate);

router.get(
  '/',
  route(async (req, res) => {
    const q = parse(requestListQuery, req.query);
    const { rows, count } = await listRequests(getAuth(req), q);
    return paged(res, rows, count, q);
  })
);

router.get(
  '/fulfilment-queue',
  requireRole(ROLES.STORES),
  route(async (req, res) => {
    const q = parse(queueQuery, req.query);
    const { rows, count, counts, capped } = await fulfilmentQueue(getAuth(req), q);
    paged(res, rows, count, q, { counts, capped });
  })
);

router.get(
  '/counts',
  route(async (req, res) => ok(res, await countRequests(getAuth(req), parse(requestCountsQuery, req.query))))
);

router.get(
  '/summary',
  route(async (req, res) => ok(res, await requestSummary(getAuth(req), parse(requestCountsQuery, req.query))))
);

router.get(
  '/employees',
  requireRole(ROLES.SECTION_REP),
  route(async (req, res) => ok(res, await searchEmployees(getAuth(req), parse(employeeSearchQuery, req.query).q)))
);

router.get(
  '/catalogue',
  requireRole(ROLES.SECTION_REP),
  route(async (_req, res) => ok(res, await requestCatalogue()))
);

router.get(
  '/employees/:employeeId/eligibility',
  requireRole(ROLES.SECTION_REP),
  route(async (req, res) =>
    ok(res, await employeeEligibility(getAuth(req), parse(employeeIdParam, req.params).employeeId))
  )
);

router.get(
  '/:id',
  route(async (req, res) => ok(res, await getRequest(getAuth(req), parse(uuidParam, req.params).id)))
);

router.get(
  '/:id/stock-options',
  requireRole(ROLES.STORES),
  route(async (req, res) => ok(res, await stockOptions(getAuth(req), parse(uuidParam, req.params).id)))
);

router.get(
  '/:id/substitutes',
  requireRole(ROLES.STORES),
  route(async (req, res) =>
    ok(res, await substituteOptions(getAuth(req), parse(uuidParam, req.params).id, parse(substituteQuery, req.query).q))
  )
);

router.post(
  '/',
  requireRole(ROLES.SECTION_REP),
  route(async (req, res) => {
    const auth = getAuth(req);
    const id = await createRequest(auth, parse(createRequestBody, req.body));
    await audit(req, 'REQUEST_CREATED', 'Request', id);
    const created = await getRequest(auth, id);
    // An own request may already be past the section rep
    notifyNextApprovers(id, created.status, auth.userId);
    return ok(res, created, 201);
  })
);

router.post(
  '/:id/approve',
  route(async (req, res) => {
    const auth = getAuth(req);
    const { id } = parse(uuidParam, req.params);
    const { comment } = parse(approveBody, req.body);
    const step = await approveRequest(auth, id, comment);
    await audit(req, 'REQUEST_APPROVED', 'Request', id, { ...step, comment });
    notifyNextApprovers(id, step.to, auth.userId);
    return ok(res, await getRequest(auth, id));
  })
);

router.post(
  '/:id/reject',
  route(async (req, res) => {
    const auth = getAuth(req);
    const { id } = parse(uuidParam, req.params);
    const { reason } = parse(rejectBody, req.body);
    const step = await rejectRequest(auth, id, reason);
    await audit(req, 'REQUEST_REJECTED', 'Request', id, { ...step, reason });
    notifyRejected(id, auth.userId, reason);
    return ok(res, await getRequest(auth, id));
  })
);

router.post(
  '/:id/cancel',
  requireRole(ROLES.SECTION_REP),
  route(async (req, res) => {
    const auth = getAuth(req);
    const { id } = parse(uuidParam, req.params);
    const { reason } = parse(cancelBody, req.body);
    const step = await cancelRequest(auth, id, reason);
    await audit(req, 'REQUEST_CANCELLED', 'Request', id, { ...step, reason });
    return ok(res, await getRequest(auth, id));
  })
);

router.post(
  '/:id/fulfil',
  requireRole(ROLES.STORES),
  route(async (req, res) => {
    const auth = getAuth(req);
    const { id } = parse(uuidParam, req.params);
    const result = await fulfilRequest(auth, id, parse(fulfilBody, req.body));
    await audit(req, 'REQUEST_FULFILLED', 'Request', id, { from: result.from, to: result.to, issued: result.issued });
    notifyIssued(id, auth.userId, result.issued, result.outstanding);
    return ok(res, await getRequest(auth, id));
  })
);

router.post(
  '/:id/back-order',
  requireRole(ROLES.STORES),
  route(async (req, res) => {
    const auth = getAuth(req);
    const { id } = parse(uuidParam, req.params);
    const result = await setBackOrders(auth, id, parse(backOrderBody, req.body));
    await audit(req, 'REQUEST_BACK_ORDER', 'Request', id, { changed: result.changed });
    noticeBackOrdered(id, auth.userId, result.changed.filter((c) => c.newly).map((c) => c.requestItemId));
    return ok(res, await getRequest(auth, id));
  })
);

export default defineModule({ path: '/requests', router });
