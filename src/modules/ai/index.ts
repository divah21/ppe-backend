import { Router } from 'express';
import { audit } from '../../core/audit';
import { ROLES, getAuth, requireRole } from '../../core/auth';
import { AppError, conflict } from '../../core/errors';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { logger } from '../../core/logger';
import { openStream } from '../../core/sse';
import { defineModule } from '../../core/module';
import { aiSite, aiUser, canUseAi } from './access';
import { Cancelled, aiConfigured } from './agent';
import { loadBrand, renderDocx, renderPdf, withChartSvgs } from '../../core/report';
import { deleteConversation, getConversation, listConversations, ownConversation, renameConversation, sendMessage } from './conversations';
import { chatBody, conversationListQuery, downloadQuery, messageBody, promptDraftBody, promptParam, promptTestBody, promptVersionParam, renameBody, reportBody } from './schemas';
import { activateVersion, listPrompts, promptVersions, resetPrompt, saveDraft } from './prompts';
import { chat, getReport, listReports, startReport, testPrompt } from './service';
import { budgetStatus, usageByUser } from './usage';

const router = Router();
router.use(...aiSite);

router.get(
  '/status',
  route(async (req, res) => {
    ok(res, { enabled: canUseAi(getAuth(req)), configured: aiConfigured(), ...(await budgetStatus(getAuth(req).userId)) });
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

router.get(
  '/conversations',
  aiUser,
  route(async (req, res) => {
    const query = parse(conversationListQuery, req.query);
    const { rows, total } = await listConversations(getAuth(req), query);
    paged(res, rows, total, query);
  })
);

router.get('/conversations/:id', aiUser, route(async (req, res) => ok(res, await getConversation(getAuth(req), parse(uuidParam, req.params).id))));

router.patch(
  '/conversations/:id',
  aiUser,
  route(async (req, res) => ok(res, await renameConversation(getAuth(req), parse(uuidParam, req.params).id, parse(renameBody, req.body).title)))
);

router.delete(
  '/conversations/:id',
  aiUser,
  route(async (req, res) => {
    await deleteConversation(getAuth(req), parse(uuidParam, req.params).id);
    ok(res, { deleted: true });
  })
);

/**
 * Asks Abi in a conversation (a new one without an id) and streams the answer as server-sent events:
 * conversation, step, delta, reset, sources, then done or error.
 */
router.post(
  ['/conversations/messages', '/conversations/:id/messages'],
  aiUser,
  route(async (req, res) => {
    const auth = getAuth(req);
    const id = req.params.id ? parse(uuidParam, req.params).id : null;
    const input = parse(messageBody, req.body);
    // A missing conversation is a plain 404, before the stream starts
    if (id) await ownConversation(auth, id);
    // Closing the chat aborts the signal, so no model keeps running (or spending) for nobody
    const stream = openStream(res);
    let result: Awaited<ReturnType<typeof sendMessage>> | null = null;
    try {
      result = await sendMessage(auth, id, input, stream.emit, stream.signal);
    } catch (err) {
      if (!(err instanceof Cancelled)) {
        if (!(err instanceof AppError)) logger.error({ err: (err as Error).message }, 'Abi chat failed');
        stream.emit('error', { message: err instanceof AppError ? err.message : 'Abi could not answer that. Try again.' });
      }
    } finally {
      stream.close();
    }
    if (result) await audit(req, 'AI_CHAT', 'AI', null, { looked: result.steps, conversationId: result.conversationId });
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

router.get(
  '/reports/:id',
  aiUser,
  route(async (req, res) => {
    const report = await getReport(getAuth(req), parse(uuidParam, req.params).id);
    // Polled while the report is written, so branding is read only once there is something to draw
    ok(res, { ...report, doc: report.doc && withChartSvgs(report.doc, (await loadBrand({ logo: false })).accent) });
  })
);

router.get(
  '/reports/:id/download',
  aiUser,
  route(async (req, res) => {
    const [report, brand] = await Promise.all([getReport(getAuth(req), parse(uuidParam, req.params).id), loadBrand()]);
    if (report.status !== 'ready' || !report.doc) throw conflict('This report is not ready');
    const { format } = parse(downloadQuery, req.query);
    const file = format === 'pdf' ? await renderPdf(report.doc, brand) : await renderDocx(report.doc, brand);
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

// Abi's prompts: admins draft, try, activate and roll back; the fixed rules are shown but not editable
const admin = requireRole(ROLES.ADMIN);

router.get('/prompts', admin, route(async (_req, res) => ok(res, await listPrompts())));

router.get('/prompts/:key/versions', admin, route(async (req, res) => ok(res, await promptVersions(parse(promptParam, req.params).key))));

router.post(
  '/prompts/:key/versions',
  admin,
  route(async (req, res) => {
    const { key } = parse(promptParam, req.params);
    const body = parse(promptDraftBody, req.body);
    const saved = await saveDraft(key, body.content, body.note, getAuth(req).userId);
    await audit(req, 'AI_PROMPT_DRAFT', 'AiPrompt', null, { key, version: saved.version, note: body.note ?? null });
    ok(res, saved, 201);
  })
);

router.post(
  '/prompts/:key/versions/:version/activate',
  admin,
  route(async (req, res) => {
    const { key, version } = parse(promptVersionParam, req.params);
    await activateVersion(key, version, getAuth(req).userId);
    await audit(req, 'AI_PROMPT_ACTIVATE', 'AiPrompt', null, { key, version });
    ok(res, { key, version });
  })
);

router.post(
  '/prompts/:key/reset',
  admin,
  route(async (req, res) => {
    const { key } = parse(promptParam, req.params);
    const retired = await resetPrompt(key);
    await audit(req, 'AI_PROMPT_RESET', 'AiPrompt', null, { key, retired });
    ok(res, { key, version: 0 });
  })
);

router.post(
  '/prompts/:key/test',
  admin,
  route(async (req, res) => {
    const { key } = parse(promptParam, req.params);
    const body = parse(promptTestBody, req.body);
    // Trying a prompt can take a minute; stop the model when the admin's browser gives up
    const stop = new AbortController();
    res.on('close', () => !res.writableEnded && stop.abort());
    const result = await testPrompt(getAuth(req), key, body.content, body.sample, stop.signal);
    await audit(req, 'AI_PROMPT_TEST', 'AiPrompt', null, { key, ms: result.ms });
    ok(res, result);
  })
);

export default defineModule({ path: '/ai', router });
