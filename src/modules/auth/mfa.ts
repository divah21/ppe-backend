import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { CookieOptions, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { QueryTypes, type Transaction } from 'sequelize';
import { config } from '../../core/config';
import { models, sequelize } from '../../core/db';
import { AppError } from '../../core/errors';
import { matchTotp, newTotpSecret, otpauthUri } from '../../core/totp';

/*
 * Two-factor sign-in with an authenticator app. The TOTP secret is encrypted at rest with
 * MFA_ENCRYPTION_KEY; recovery codes are stored as hashes and work once each.
 */

/** Idempotent bootstrap, mirrored by migration 20261204000000-create-user-mfa. */
export const ensureMfaTables = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS user_mfa (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      secret_enc TEXT NOT NULL,
      enabled_at TIMESTAMPTZ,
      last_step BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash CHAR(64) NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, code_hash)
    );
  `);

const unavailable = () => new AppError('CONFLICT', 'Two-factor sign-in is not set up on this server. Contact your administrator.');

const key = () => {
  if (!config.mfaKey) throw unavailable();
  return config.mfaKey;
};

// The user id is authenticated data, so a secret copied onto another account does not decrypt
const encrypt = (userId: string, secret: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv).setAAD(Buffer.from(userId));
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
};

const decrypt = (userId: string, stored: string) => {
  const [, iv, tag, data] = stored.split('.').map((p) => Buffer.from(p, 'base64url'));
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), iv!).setAAD(Buffer.from(userId));
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(data!), decipher.final()]).toString('utf8');
  } catch (err) {
    if (err instanceof AppError) throw err;
    // MFA_ENCRYPTION_KEY changed since this secret was saved; an admin reset is the way back
    throw new AppError('CONFLICT', 'Your two-factor sign-in cannot be checked. Ask an administrator to reset it.');
  }
};

export const mfaAvailable = () => config.mfaKey !== null;

/** The admin's "require two-factor sign-in for everyone" switch. */
export const mfaRequired = async () => {
  const row = await models.Setting.findOne({ where: { category: 'security', key: 'requireTwoFactor' }, attributes: ['value'] });
  return row?.value === 'true';
};

type MfaRow = { secret_enc: string; enabled_at: Date | null; last_step: string | null };

const loadMfa = async (userId: string, t?: Transaction) => {
  const [row] = await sequelize.query<MfaRow>(
    `SELECT secret_enc, enabled_at, last_step FROM user_mfa WHERE user_id = :userId${t ? ' FOR UPDATE' : ''}`,
    { replacements: { userId }, type: QueryTypes.SELECT, transaction: t }
  );
  return row ?? null;
};

export const isMfaEnabled = async (userId: string) => !!(await loadMfa(userId))?.enabled_at;

/**
 * The step a correct password leads to: a code for accounts with 2FA, setting it up when it is
 * required (and the server can store secrets), or none. Shared by the v2 and classic sign-ins.
 */
export const secondStepFor = async (userId: string): Promise<'verify' | 'enrol' | null> => {
  const [enabled, required] = await Promise.all([isMfaEnabled(userId), mfaRequired()]);
  if (enabled) return 'verify';
  return required && mfaAvailable() ? 'enrol' : null;
};

export const mfaStatus = async (userId: string) => {
  const [row] = await sequelize.query<{ enabled_at: Date | null; left: string }>(
    `SELECT m.enabled_at,
            (SELECT COUNT(*) FROM user_mfa_recovery_codes c WHERE c.user_id = m.user_id AND c.used_at IS NULL) AS left
     FROM user_mfa m WHERE m.user_id = :userId`,
    { replacements: { userId }, type: QueryTypes.SELECT }
  );
  const enabled = !!row?.enabled_at;
  return {
    enabled,
    enabledAt: row?.enabled_at ?? null,
    required: await mfaRequired(),
    available: mfaAvailable(),
    recoveryCodesLeft: enabled ? Number(row!.left) : 0,
  };
};

const issuer = async () => {
  const row = await models.Setting.findOne({ where: { category: 'general', key: 'systemName' }, attributes: ['value'] });
  return (row?.value as string | undefined) || 'PPE System';
};

/** Starts (or restarts) setting up an authenticator; the account stays without 2FA until confirmed. */
export const startEnrolment = async (userId: string, username: string) => {
  const secret = newTotpSecret();
  const [saved] = await sequelize.query<{ user_id: string }>(
    `INSERT INTO user_mfa (user_id, secret_enc) VALUES (:userId, :enc)
     ON CONFLICT (user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, last_step = NULL, updated_at = NOW()
       WHERE user_mfa.enabled_at IS NULL
     RETURNING user_id`,
    { replacements: { userId, enc: encrypt(userId, secret) }, type: QueryTypes.SELECT }
  );
  if (!saved) throw new AppError('CONFLICT', 'Two-factor sign-in is already on for this account');
  return { secret, otpauthUri: otpauthUri(secret, username, await issuer()) };
};

const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RECOVERY_COUNT = 10;

const normaliseRecovery = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');
// Keyed, so a copy of the table alone is not enough to guess codes offline
const hashRecovery = (code: string) => createHmac('sha256', key()).update(normaliseRecovery(code)).digest('hex');

const newRecoveryCode = () => {
  const chars = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
};

const replaceRecoveryCodes = async (userId: string, t: Transaction) => {
  const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
  await sequelize.query('DELETE FROM user_mfa_recovery_codes WHERE user_id = :userId', { replacements: { userId }, transaction: t });
  await sequelize.query(
    `INSERT INTO user_mfa_recovery_codes (user_id, code_hash) VALUES ${codes.map((_, i) => `(:userId, :h${i})`).join(', ')}`,
    { replacements: { userId, ...Object.fromEntries(codes.map((c, i) => [`h${i}`, hashRecovery(c)])) }, transaction: t }
  );
  return codes;
};

/** Accepts a TOTP code once: a step at or before the last accepted one is refused. */
const acceptTotp = async (userId: string, row: MfaRow, code: string, t: Transaction) => {
  const step = matchTotp(decrypt(userId, row.secret_enc), code);
  if (step === null || (row.last_step !== null && step <= Number(row.last_step))) return false;
  await sequelize.query('UPDATE user_mfa SET last_step = :step, updated_at = NOW() WHERE user_id = :userId', {
    replacements: { userId, step },
    transaction: t,
  });
  return true;
};

/** Confirms the authenticator with a first code, turns 2FA on and returns fresh recovery codes. */
export const confirmEnrolment = (userId: string, code: string) =>
  sequelize.transaction(async (t) => {
    const row = await loadMfa(userId, t);
    if (!row) throw new AppError('CONFLICT', 'Start setting up two-factor sign-in first');
    if (row.enabled_at) throw new AppError('CONFLICT', 'Two-factor sign-in is already on for this account');
    if (!(await acceptTotp(userId, row, code, t))) return null;
    await sequelize.query('UPDATE user_mfa SET enabled_at = NOW(), updated_at = NOW() WHERE user_id = :userId', {
      replacements: { userId },
      transaction: t,
    });
    return replaceRecoveryCodes(userId, t);
  });

/** Checks a sign-in code: an authenticator code, or one unused recovery code. */
export const verifySecondFactor = (userId: string, code: string): Promise<'totp' | 'recovery' | null> =>
  sequelize.transaction(async (t) => {
    const row = await loadMfa(userId, t);
    if (!row?.enabled_at) return null;
    const trimmed = code.trim();
    if (/^\d{6}$/.test(trimmed)) return (await acceptTotp(userId, row, trimmed, t)) ? 'totp' : null;
    const [used] = await sequelize.query(
      `UPDATE user_mfa_recovery_codes SET used_at = NOW()
       WHERE user_id = :userId AND code_hash = :hash AND used_at IS NULL RETURNING code_hash`,
      { replacements: { userId, hash: hashRecovery(trimmed) }, type: QueryTypes.SELECT, transaction: t }
    );
    return used ? 'recovery' : null;
  });

export const regenerateRecoveryCodes = (userId: string) =>
  sequelize.transaction(async (t) => {
    if (!(await loadMfa(userId, t))?.enabled_at) throw new AppError('CONFLICT', 'Two-factor sign-in is not on for this account');
    return replaceRecoveryCodes(userId, t);
  });

/** Turns 2FA off for a user; the next sign-in asks them to set it up again when it is required. */
export const removeMfa = (userId: string) =>
  sequelize.transaction(async (transaction) => {
    const opts = { replacements: { userId }, transaction };
    const [, meta] = await sequelize.query('DELETE FROM user_mfa WHERE user_id = :userId', opts);
    await sequelize.query('DELETE FROM user_mfa_recovery_codes WHERE user_id = :userId', opts);
    return ((meta as { rowCount?: number } | undefined)?.rowCount ?? 0) > 0;
  });

/** Ends every live session of an account without a second factor, for when the admin makes it required. */
const WITHOUT_MFA = 'NOT EXISTS (SELECT 1 FROM user_mfa m WHERE m.user_id = s.user_id AND m.enabled_at IS NOT NULL)';
export const revokeSessionsWithoutMfa = () =>
  sequelize.query(
    `UPDATE auth_sessions s SET revoked_at = NOW() WHERE s.revoked_at IS NULL AND ${WITHOUT_MFA};
     UPDATE mcp_tokens s SET revoked_at = NOW() WHERE s.revoked_at IS NULL AND ${WITHOUT_MFA}`
  );

export type ChallengeStage = 'verify' | 'enrol';

export const CHALLENGE_COOKIE = 'ppe_mfa';
const CHALLENGE_PATH = '/api/v2/auth/mfa';
const CHALLENGE_TTL_SEC = 5 * 60;
const MAX_ATTEMPTS = 5;
const challengeCookie: CookieOptions = { httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', path: CHALLENGE_PATH };

// Wrong codes per challenge. The API is one process, so memory is enough; a restart only resets counts.
const attempts = new Map<string, { count: number; expires: number }>();

export const issueChallenge = (res: Response, userId: string, stage: ChallengeStage) => {
  const token = jwt.sign({ stage }, config.jwtSecret, {
    subject: userId,
    jwtid: randomUUID(),
    expiresIn: CHALLENGE_TTL_SEC,
    audience: 'ppe-v2-mfa',
  });
  res.cookie(CHALLENGE_COOKIE, token, { ...challengeCookie, maxAge: CHALLENGE_TTL_SEC * 1000 });
};

export const clearChallenge = (res: Response) => res.clearCookie(CHALLENGE_COOKIE, challengeCookie);

export interface Challenge {
  userId: string;
  stage: ChallengeStage;
  id: string;
}

export const peekChallenge = (req: Request): Challenge | null => {
  const token = req.cookies?.[CHALLENGE_COOKIE];
  if (typeof token !== 'string' || !token) return null;
  try {
    const claims = jwt.verify(token, config.jwtSecret, { audience: 'ppe-v2-mfa' });
    if (typeof claims === 'string' || !claims.sub || !claims.jti) return null;
    if (claims.stage !== 'verify' && claims.stage !== 'enrol') return null;
    if ((attempts.get(claims.jti)?.count ?? 0) >= MAX_ATTEMPTS) return null;
    return { userId: claims.sub, stage: claims.stage, id: claims.jti };
  } catch {
    return null;
  }
};

export const signInExpired = () =>
  new AppError('UNAUTHENTICATED', 'Your sign-in has expired. Enter your username and password again.');

export const readChallenge = (req: Request, stage: ChallengeStage): Challenge => {
  const challenge = peekChallenge(req);
  if (!challenge || challenge.stage !== stage) throw signInExpired();
  return challenge;
};

const countAttempt = (challenge: Challenge, spend: boolean) => {
  const now = Date.now();
  for (const [id, entry] of attempts) if (entry.expires < now) attempts.delete(id);
  const entry = attempts.get(challenge.id) ?? { count: 0, expires: now + CHALLENGE_TTL_SEC * 1000 };
  entry.count = spend ? MAX_ATTEMPTS : entry.count + 1;
  attempts.set(challenge.id, entry);
  return MAX_ATTEMPTS - entry.count;
};

/**
 * Takes one of the challenge's five tries before the code is checked, so guesses sent in
 * parallel cannot all pass the count. Returns the tries left after this one.
 */
export const takeAttempt = (challenge: Challenge) => countAttempt(challenge, false);

/** A challenge works for one successful sign-in only. */
export const spendChallenge = (challenge: Challenge) => countAttempt(challenge, true);
