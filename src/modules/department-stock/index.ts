import { Router } from 'express';
import { audit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { getRequest } from '../requests/service';
import { adjustBody, bulkRequestBody, minLevelBody, returnBody, storeIssueBody, storeListQuery } from './schemas';
import { adjustStoreLine, createBulkRequest, issueFromStore, listStoreLines, returnToMain, setMinLevel, storeSummary } from './service';

const router = Router();
router.use(authenticate);

// Stores, SHEQ and admin oversee every store; HODs and department reps run their own
const canRead = requireRole(ROLES.STORES, ROLES.SHEQ, ROLES.HOD, ROLES.DEPARTMENT_REP);
const canRun = requireRole(ROLES.HOD, ROLES.DEPARTMENT_REP);

router.get(
  '/',
  canRead,
  route(async (req, res) => {
    const q = parse(storeListQuery, req.query);
    const { rows, count } = await listStoreLines(getAuth(req), q);
    paged(res, rows, count, q);
  })
);

router.get(
  '/summary',
  canRead,
  route(async (req, res) => ok(res, await storeSummary(getAuth(req))))
);

router.post(
  '/requests',
  canRun,
  route(async (req, res) => {
    const auth = getAuth(req);
    const id = await createBulkRequest(auth, parse(bulkRequestBody, req.body));
    await audit(req, 'REQUEST_CREATED', 'Request', id, { kind: 'DEPARTMENT' });
    ok(res, await getRequest(auth, id), 201);
  })
);

router.post(
  '/issue',
  canRun,
  route(async (req, res) => {
    const result = await issueFromStore(getAuth(req), parse(storeIssueBody, req.body));
    await audit(req, 'DEPARTMENT_ISSUE', 'Employee', result.employeeId, { issued: result.issued, totalCost: result.totalCost });
    ok(res, result);
  })
);

router.put(
  '/:id/min-level',
  canRun,
  route(async (req, res) => {
    const id = parse(uuidParam, req.params).id;
    const input = parse(minLevelBody, req.body);
    const result = await setMinLevel(getAuth(req), id, input);
    await audit(req, 'STOCK_MIN_LEVEL', 'DepartmentStock', id, input);
    ok(res, result);
  })
);

router.post(
  '/:id/adjust',
  canRun,
  route(async (req, res) => {
    const id = parse(uuidParam, req.params).id;
    const input = parse(adjustBody, req.body);
    const result = await adjustStoreLine(getAuth(req), id, input);
    await audit(req, 'STOCK_ADJUST', 'DepartmentStock', id, { ...input });
    ok(res, result);
  })
);

router.post(
  '/:id/return',
  canRun,
  route(async (req, res) => {
    const id = parse(uuidParam, req.params).id;
    const input = parse(returnBody, req.body);
    const result = await returnToMain(getAuth(req), id, input);
    await audit(req, 'STOCK_TRANSFER', 'DepartmentStock', id, { ...input, to: 'Main Stores' });
    ok(res, result);
  })
);

export default defineModule({ path: '/department-stock', router });
