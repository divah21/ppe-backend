import { Router } from 'express';
import { audit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { requireFeature } from '../../core/features';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { runAnomalyRules } from './engine';
import { anomalyListQuery, decisionBody } from './schemas';
import { anomalySummary, decideAnomaly, getAnomaly, listAnomalies, reopenAnomaly } from './service';

const router = Router();
router.use(authenticate, requireFeature('anomalyReview'), requireRole(ROLES.SHEQ));

router.get(
  '/',
  route(async (req, res) => {
    const q = parse(anomalyListQuery, req.query);
    const [{ rows, count }, summary] = await Promise.all([listAnomalies(q), anomalySummary()]);
    paged(res, rows, count, q, { summary });
  })
);

router.post(
  '/run',
  route(async (req, res) => {
    const results = await runAnomalyRules();
    await audit(req, 'ANOMALY_RUN', 'Anomaly', null, { results });
    ok(res, results);
  })
);

router.get('/:id', route(async (req, res) => ok(res, await getAnomaly(parse(uuidParam, req.params).id))));

router.post(
  '/:id/decide',
  route(async (req, res) => {
    const id = parse(uuidParam, req.params).id;
    const input = parse(decisionBody, req.body);
    const result = await decideAnomaly(id, getAuth(req).userId, input);
    await audit(req, 'ANOMALY_DECISION', 'Anomaly', id, { ...input, quarantinedLines: result.quarantinedLines });
    ok(res, result);
  })
);

router.post(
  '/:id/reopen',
  route(async (req, res) => {
    const id = parse(uuidParam, req.params).id;
    const result = await reopenAnomaly(id);
    await audit(req, 'ANOMALY_REOPEN', 'Anomaly', id, {});
    ok(res, result);
  })
);

export default defineModule({ path: '/anomalies', router });
