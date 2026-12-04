import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { audit } from '../../core/audit';
import {
  REFRESH_COOKIE,
  authenticate,
  clearAuthCookies,
  getAuth,
  loadUser,
  setAuthCookies,
  signAccessToken,
} from '../../core/auth';
import { models } from '../../core/db';
import { AppError, badRequest, fieldError, notFound } from '../../core/errors';
import { ok, parse, route } from '../../core/http';
import { defineModule } from '../../core/module';
import { revokePasswordTokens } from '../../core/password-tokens';
import { createSession, idleState, revokeSession, revokeUserSessions, rotateSession, touchSession } from '../../core/sessions';
import {
  clearChallenge,
  confirmEnrolment,
  issueChallenge,
  mfaRequired,
  mfaStatus,
  peekChallenge,
  readChallenge,
  secondStepFor,
  signInExpired,
  regenerateRecoveryCodes,
  removeMfa,
  spendChallenge,
  startEnrolment,
  takeAttempt,
  verifySecondFactor,
  type Challenge,
  type ChallengeStage,
} from './mfa';
import { changePasswordBody, loginBody, mfaCodeBody, passwordConfirmBody } from './schemas';
import { toMe, verifyCredentials } from './service';

const router = Router();

// Keyed per account (staff share one site IP), mirroring the v1 login limiter
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `v2-login:${req.ip}:${String(req.body?.username ?? '').trim().toLowerCase()}`,
  handler: (_req, res) =>
    res.status(429).json({
      error: { code: 'RATE_LIMITED', message: 'Too many failed attempts for this account. Try again in 15 minutes.' },
    }),
});

// Per-IP cap on failures across all accounts, so one host cannot spray passwords; sized like v1 for the shared site NAT
const authFloodLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `v2-auth-flood:${req.ip}`,
  handler: (_req, res) =>
    res.status(429).json({
      error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts from this network. Try again later.' },
    }),
});

/** Starts the session once every sign-in step has passed. */
const signIn = async (req: Request, res: Response, userId: string, meta: Record<string, unknown> = {}) => {
  const { sessionId, refreshToken } = await createSession(userId, { userAgent: req.get('user-agent'), ip: req.ip });
  setAuthCookies(res, signAccessToken(userId, sessionId), refreshToken);
  await models.User.update({ lastLogin: new Date() }, { where: { id: userId } });
  await audit(req, 'LOGIN', 'User', userId, { via: 'v2', ...meta }, userId);
  return toMe((await loadUser(userId))!);
};

router.post(
  '/login',
  authFloodLimiter,
  loginLimiter,
  route(async (req, res) => {
    const { username, password } = parse(loginBody, req.body);
    const found = await verifyCredentials(username, password);
    if (!found) throw new AppError('UNAUTHENTICATED', 'Incorrect username or password');
    if (!found.isActive) throw new AppError('FORBIDDEN', 'This account is inactive. Contact your administrator.');

    // The password alone does not start a session when a second step is on or required
    const stage = await secondStepFor(found.id);
    if (stage) {
      issueChallenge(res, found.id, stage);
      return ok(res, { mfa: stage });
    }
    return ok(res, await signIn(req, res, found.id));
  })
);

/** Ten failures per key in 15 minutes; successful requests do not count. */
const failureLimiter = (keyGenerator: (req: Request) => string, message: string) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator,
    handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message } }),
  });

// Wrong second-step codes per account and client, on top of the five allowed per challenge. Keyed on
// the client too, so someone else who knows the password cannot lock the owner out.
const mfaLimiter = failureLimiter(
  (req) => `v2-mfa:${peekChallenge(req)?.userId ?? ''}:${req.ip}`,
  'Too many wrong codes for this account. Try again in 15 minutes.'
);

// Wrong passwords or codes on the account's own two-factor settings, per signed-in user
const accountMfaLimiter = failureLimiter(
  (req) => `v2-mfa-account:${req.auth?.userId ?? req.ip}`,
  'Too many failed attempts. Try again in 15 minutes.'
);

// Responses carrying an authenticator key or recovery codes must not be cached anywhere
const noStore = (res: Response) => res.set('Cache-Control', 'no-store');

const activeUserId = async (challenge: Challenge) => {
  const user = await models.User.findByPk(challenge.userId, { attributes: ['id', 'username', 'isActive'] });
  if (!user?.isActive) throw signInExpired();
  return user;
};

/** Enrolment during sign-in: the authenticator key to scan. */
router.post(
  '/mfa/enrol/start',
  route(async (req, res) => {
    const user = await activeUserId(readChallenge(req, 'enrol'));
    return ok(noStore(res), await startEnrolment(user.id, user.username));
  })
);

/**
 * Checks a second-step code against the sign-in challenge. The try is counted before the check,
 * so parallel guesses share the five allowed; a correct code spends the challenge.
 */
const checkChallengeCode = async <T>(
  req: Request,
  res: Response,
  stage: ChallengeStage,
  check: (userId: string, code: string) => Promise<T | null>
) => {
  const challenge = readChallenge(req, stage);
  const { code } = parse(mfaCodeBody, req.body);
  const left = takeAttempt(challenge);
  await activeUserId(challenge);
  const result = await check(challenge.userId, code);
  if (result === null) {
    await audit(req, 'MFA_FAILED', 'User', challenge.userId, { stage }, challenge.userId);
    if (left <= 0) {
      clearChallenge(res);
      throw new AppError('UNAUTHENTICATED', 'Too many wrong codes. Enter your username and password again.');
    }
    throw new AppError('VALIDATION_FAILED', 'That code is not right. Try the latest code from your app.', {
      fieldErrors: { code: ['That code is not right'] },
    });
  }
  spendChallenge(challenge);
  clearChallenge(res);
  return { userId: challenge.userId, result };
};

router.post(
  '/mfa/enrol',
  mfaLimiter,
  route(async (req, res) => {
    const { userId, result: recoveryCodes } = await checkChallengeCode(req, res, 'enrol', confirmEnrolment);
    await audit(req, 'MFA_ENROLLED', 'User', userId, { during: 'sign-in' }, userId);
    const me = await signIn(req, res, userId, { mfa: 'enrolled' });
    return ok(noStore(res), { me, recoveryCodes });
  })
);

router.post(
  '/mfa/verify',
  mfaLimiter,
  route(async (req, res) => {
    const { userId, result: method } = await checkChallengeCode(req, res, 'verify', verifySecondFactor);
    if (method === 'recovery') await audit(req, 'MFA_RECOVERY_CODE_USED', 'User', userId, {}, userId);
    return ok(res, await signIn(req, res, userId, { mfa: method }));
  })
);

router.post(
  '/refresh',
  route(async (req, res) => {
    const token = req.cookies?.[REFRESH_COOKIE];
    const rotated = typeof token === 'string' ? await rotateSession(token) : null;
    const user = rotated ? await models.User.findByPk(rotated.userId, { attributes: ['id', 'isActive'] }) : null;
    if (!rotated || !user?.isActive) {
      if (rotated) await revokeSession(rotated.sessionId);
      clearAuthCookies(res);
      throw new AppError('UNAUTHENTICATED', 'Your session has ended. Please sign in again.');
    }
    if (rotated.kind === 'rotated') {
      setAuthCookies(res, signAccessToken(rotated.userId, rotated.sessionId), rotated.refreshToken);
    }
    return ok(res, { refreshed: true });
  })
);

router.post(
  '/logout',
  route(async (req, res) => {
    const token = req.cookies?.[REFRESH_COOKIE];
    const sessionId = typeof token === 'string' ? token.split('.')[0] : undefined;
    if (sessionId && /^[0-9a-f-]{36}$/i.test(sessionId)) await revokeSession(sessionId);
    clearAuthCookies(res);
    res.status(204).end();
  })
);

router.get(
  '/me',
  authenticate,
  route(async (req, res) => ok(res, await toMe(getAuth(req).user)))
);

/**
 * Idle sign-out. POST says the person did something; the client sends it on real input only
 * (throttled). GET reads the limit and the time idle so far without counting as activity, for
 * the countdown and for background re-syncs.
 */
router.get(
  '/activity',
  authenticate,
  route(async (req, res) => {
    const state = await idleState(getAuth(req).sessionId);
    if (!state) throw new AppError('UNAUTHENTICATED', 'Please sign in');
    return ok(res, state);
  })
);

router.post(
  '/activity',
  authenticate,
  route(async (req, res) => {
    const idleTimeoutMinutes = await touchSession(getAuth(req).sessionId);
    if (idleTimeoutMinutes === null) throw new AppError('UNAUTHENTICATED', 'Please sign in');
    return ok(res, { idleTimeoutMinutes, idleSeconds: 0 });
  })
);

router.post(
  '/change-password',
  authenticate,
  authFloodLimiter,
  route(async (req, res) => {
    const { currentPassword, newPassword } = parse(changePasswordBody, req.body);
    const auth = getAuth(req);
    const user = await models.User.findByPk(auth.userId);
    if (!user) throw notFound('User');
    if (!(await user.verifyPassword(currentPassword))) throw badRequest('Your current password is incorrect');

    await user.update({ passwordHash: newPassword, mustChangePassword: false });
    await revokePasswordTokens(user.id);
    // Other devices must sign in again with the new password
    await revokeUserSessions(auth.userId, auth.sessionId);
    return ok(res, await toMe((await loadUser(auth.userId))!));
  })
);


router.get(
  '/mfa',
  authenticate,
  route(async (req, res) => ok(res, await mfaStatus(getAuth(req).userId)))
);

router.post(
  '/mfa/setup',
  authenticate,
  route(async (req, res) => {
    const { userId, user } = getAuth(req);
    return ok(noStore(res), await startEnrolment(userId, user.username as string));
  })
);

router.post(
  '/mfa/setup/confirm',
  authenticate,
  accountMfaLimiter,
  route(async (req, res) => {
    const { userId, sessionId } = getAuth(req);
    const { code } = parse(mfaCodeBody, req.body);
    const recoveryCodes = await confirmEnrolment(userId, code);
    if (!recoveryCodes) throw fieldError('code', 'That code is not right. Try the latest code from your app.');
    // Sessions started with only a password end; this one continues
    await revokeUserSessions(userId, sessionId);
    await audit(req, 'MFA_ENROLLED', 'User', userId, { during: 'account' });
    return ok(noStore(res), { recoveryCodes });
  })
);

/** Password re-entry for changes that weaken or replace the second factor. */
const confirmPassword = async (req: Request) => {
  const { password } = parse(passwordConfirmBody, req.body);
  const user = await models.User.findByPk(getAuth(req).userId);
  if (!user || !(await user.verifyPassword(password))) throw fieldError('password', 'Your password is incorrect');
};

router.post(
  '/mfa/disable',
  authenticate,
  accountMfaLimiter,
  route(async (req, res) => {
    if (await mfaRequired()) throw new AppError('CONFLICT', 'Your administrator requires two-factor sign-in, so it cannot be turned off');
    await confirmPassword(req);
    if (!(await removeMfa(getAuth(req).userId))) throw new AppError('CONFLICT', 'Two-factor sign-in is not on for this account');
    await audit(req, 'MFA_DISABLED', 'User', getAuth(req).userId);
    return ok(res, await mfaStatus(getAuth(req).userId));
  })
);

router.post(
  '/mfa/recovery-codes',
  authenticate,
  accountMfaLimiter,
  route(async (req, res) => {
    await confirmPassword(req);
    const recoveryCodes = await regenerateRecoveryCodes(getAuth(req).userId);
    await audit(req, 'MFA_RECOVERY_CODES_REGENERATED', 'User', getAuth(req).userId);
    return ok(noStore(res), { recoveryCodes });
  })
);

export default defineModule({ path: '/auth', router });
