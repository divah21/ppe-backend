import { Router, type Request, type RequestHandler } from 'express';
import { audit } from '../../core/audit';
import { AI_ROLES, ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { conflict, forbidden } from '../../core/errors';
import { requireFeature } from '../../core/features';
import { ok, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { aiConfigured } from './agent';
import { toDocx, toPdf } from './render';
import { chatBody, downloadQuery, reportBody } from './schemas';
import { chat, getReport, listReports, startReport } from './service';
import { budgetStatus, usageByUser } from './usage';

const router = Router();
router.use(authenticate, requireFeature('aiAssistant'), requireRole(...AI_ROLES));

/** An admin switches the assistant on per person, admins included */
const hasAccess = (req: Request) => !!getAuth(req).user.aiEnabled;
const aiUser: RequestHandler = (req, _res, next) =>
  next(hasAccess(req) ? undefined : forbidden('An admin has not switched the AI assistant on for you'));

router.get(
  '/status',
  route(async (req, res) => {
    ok(res, { enabled: hasAccess(req), configured: aiConfigured(), ...(await budgetStatus(getAuth(req).userId)) });
  })
);

router.post(
  '/chat',
  aiUser,
  route(async (req, res) => {
    const input = parse(chatBody, req.body);
    const result = await chat(getAuth(req), input);
    await audit(req, 'AI_CHAT', 'AI', null, { looked: result.steps });
    ok(res, result);
  })
);

router.get('/reports', aiUser, route(async (req, res) => ok(res, await listReports(getAuth(req)))));

router.post(
  '/reports',
  aiUser,
  route(async (req, res) => {
    const input = parse(reportBody, req.body);
    const report = await startReport(getAuth(req), input);
    await audit(req, 'AI_REPORT', 'AIReport', report.id, { template: input.template, from: input.from, to: input.to });
    ok(res, report, 202);
  })
);

router.get('/reports/:id', aiUser, route(async (req, res) => ok(res, await getReport(getAuth(req), parse(uuidParam, req.params).id))));

router.get(
  '/reports/:id/download',
  aiUser,
  route(async (req, res) => {
    const report = await getReport(getAuth(req), parse(uuidParam, req.params).id);
    if (report.status !== 'ready') throw conflict('This report is not ready');
    const { format } = parse(downloadQuery, req.query);
    const subtitle = `${report.from} to ${report.to} · drafted with AI from system data; check before sharing`;
    const file = format === 'pdf' ? await toPdf(report.title, subtitle, report.markdown) : await toDocx(report.title, subtitle, report.markdown);
    const name = `${report.title.replace(/[^\w -]+/g, '').trim() || 'report'} ${report.to}.${format}`;
    res
      .type(format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
      .attachment(name)
      .send(file);
  })
);

router.get(
  '/usage',
  requireRole(ROLES.ADMIN),
  route(async (_req, res) =>
    ok(
      res,
      (await usageByUser()).map((u) => ({ userId: u.user_id, name: u.name, aiEnabled: u.ai_enabled, requests: Number(u.requests), costUsd: Number(u.cost) }))
    )
  )
);

export default defineModule({ path: '/ai', router });
