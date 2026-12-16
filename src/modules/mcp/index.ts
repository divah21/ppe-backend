import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Router, type Request, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import type { IncomingMessage } from 'node:http';
import { runAsActor } from '../../core/actor';
import { audit } from '../../core/audit';
import { getAuth, loadUser, toAuthContext } from '../../core/auth';
import { AppError, forbidden, notFound } from '../../core/errors';
import { isEnabled } from '../../core/features';
import { ok, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { canUseAi, requireAiUser } from '../ai/access';
import { tokenBody } from './schemas';
import { mcpServer } from './server';
import { createToken, listTokens, revokeToken, tokenOwner } from './tokens';

const router = Router();

/* Tokens are managed in the app, with the normal session, by people who have Ask PPE */
router.get('/tokens', requireAiUser, route(async (req, res) => ok(res, await listTokens(getAuth(req).userId))));

router.post(
  '/tokens',
  requireAiUser,
  route(async (req, res) => {
    const { name } = parse(tokenBody, req.body);
    const token = await createToken(getAuth(req).userId, name);
    await audit(req, 'MCP_TOKEN_CREATED', 'McpToken', token.id, { name });
    ok(res, token, 201);
  })
);

router.delete(
  '/tokens/:id',
  requireAiUser,
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    await revokeToken(getAuth(req).userId, id);
    await audit(req, 'MCP_TOKEN_REVOKED', 'McpToken', id);
    ok(res, { id });
  })
);

/** A personal access token in place of the session; its owner must still be able to use Ask PPE */
const attachTokenAuth = async (req: Request) => {
  if (!(await isEnabled('aiAssistant'))) throw notFound('Page');
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const owner = bearer ? await tokenOwner(bearer) : null;
  if (!owner) throw new AppError('UNAUTHENTICATED', 'Send a valid personal access token as a Bearer token');
  const user = await loadUser(owner.userId);
  if (user?.mustChangePassword) throw new AppError('PASSWORD_CHANGE_REQUIRED', 'Change your temporary password in the app first');
  const auth = user?.isActive ? toAuthContext(user, `token:${owner.tokenId}`) : null;
  if (!auth || !canUseAi(auth)) throw forbidden('This token’s account no longer has access to the AI assistant');
  req.auth = auth;
};
const tokenAuth: RequestHandler = (req, _res, next) => {
  attachTokenAuth(req).then(() => runAsActor(req.auth!.userId, next), next);
};

// Lookups skip the AI budget, so each token gets its own ceiling instead
const perToken = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.auth!.sessionId,
  handler: (_req, res) => {
    res.status(429).json({ error: { code: 'LIMIT_REACHED', message: 'Too many requests for this token. Wait a minute.' } });
  },
});

router.post(
  '/',
  tokenAuth,
  perToken,
  route(async (req, res) => {
    // Stateless: every request gets its own server, so nothing is held between calls
    const server = await mcpServer(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    // The SDK reads req.auth as its own auth info; our handlers use the request's AuthContext instead
    await transport.handleRequest(req as unknown as IncomingMessage, res, req.body);
  })
);

// Streamable HTTP's GET (server-sent events) and DELETE (end session) are not used without sessions
router.all('/', (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
});

export default defineModule({ path: '/mcp', router });
