import { Router } from 'express';
import { audit } from '../../core/audit';
import { ROLES, getAuth, requireRole } from '../../core/auth';
import { AppError, conflict } from '../../core/errors';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { logger } from '../../core/logger';
import { defineModule } from '../../core/module';
import { aiSite, aiUser, canUseAi } from './access';
import { Cancelled, aiConfigured } from './agent';
import { toDocx, toPdf } from './render';
import { deleteConversation, getConversation, listConversations, renameConversation, sendMessage, type Emit } from './conversations';
import { chatBody, conversationListQuery, downloadQuery, messageBody, renameBody, reportBody } from './schemas';
import { chat, getReport, listReports, startReport } from './service';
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
    if (id) await getConversation(auth, id);
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const write = (chunk: string) => {
      if (!res.writableEnded && !res.destroyed) res.write(chunk);
    };
    const emit: Emit = (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    // Closing the chat stops the work, so no model keeps running (or spending) for nobody
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    // Models can be quiet for a while; a comment line keeps the proxy from timing the stream out
    const heartbeat = setInterval(() => write(': ping\n\n'), 15_000);
    try {
      const result = await sendMessage(auth, id, input, emit, stop.signal);
      await audit(req, 'AI_CHAT', 'AI', null, { looked: result.steps, conversationId: result.conversationId });
    } catch (err) {
      if (!(err instanceof Cancelled)) {
        if (!(err instanceof AppError)) logger.error({ err: (err as Error).message }, 'Abi chat failed');
        emit('error', { message: err instanceof AppError ? err.message : 'Abi could not answer that. Try again.' });
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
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
