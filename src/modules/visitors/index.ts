import { Router } from 'express';
import { audit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { visitorIssueBody, visitorIssueListQuery, visitorReturnBody, visitorSearchQuery } from './schemas';
import { issueToVisitor, listVisitorIssues, returnVisitorIssue, searchVisitors } from './service';

const router = Router();
router.use(authenticate);

// Department users host visitors; Stores and SHEQ see every visitor issue
const HOSTS = [ROLES.SECTION_REP, ROLES.DEPARTMENT_REP, ROLES.HOD];
const canRead = requireRole(...HOSTS, ROLES.STORES, ROLES.SHEQ);
const canHost = requireRole(...HOSTS);

router.get(
  '/',
  canRead,
  route(async (req, res) => ok(res, await searchVisitors(getAuth(req), parse(visitorSearchQuery, req.query).q)))
);

router.get(
  '/issues',
  canRead,
  route(async (req, res) => {
    const q = parse(visitorIssueListQuery, req.query);
    const { rows, count } = await listVisitorIssues(getAuth(req), q);
    paged(res, rows, count, q);
  })
);

router.post(
  '/issue',
  canHost,
  route(async (req, res) => {
    const result = await issueToVisitor(getAuth(req), parse(visitorIssueBody, req.body));
    await audit(req, 'VISITOR_ISSUE', 'Visitor', result.visitorId, { issued: result.issued, requestId: result.requestId, owed: result.owed });
    ok(res, result, 201);
  })
);

router.post(
  '/issues/:id/return',
  canHost,
  route(async (req, res) => {
    const id = parse(uuidParam, req.params).id;
    const input = parse(visitorReturnBody, req.body);
    const result = await returnVisitorIssue(getAuth(req), id, input);
    await audit(req, 'VISITOR_RETURN', 'Allocation', id, { ...input });
    ok(res, result);
  })
);

export default defineModule({ path: '/visitors', router });
