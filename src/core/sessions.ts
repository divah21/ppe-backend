import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { config } from './config';
import { IDLE_TIMEOUT_MINUTES } from './idle-timeout';
import { sequelize } from './db';

/*
 * Server-side sessions backing the refresh cookie. The cookie holds "<sessionId>.<secret>";
 * only a hash of the secret is stored. Each refresh rotates the secret, and presenting an
 * old secret for a live session is treated as theft: the session is revoked.
 */

/** SHA-256 of a secret, as stored; also used for personal access tokens */
export const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const newSecret = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** Idempotent bootstrap, mirrored by migration 20261028000000-create-auth-sessions. */
export const ensureSessionTable = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      secret_hash CHAR(64) NOT NULL,
      previous_hash CHAR(64),
      rotated_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      user_agent TEXT,
      ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_user_id_idx ON auth_sessions (user_id);
    DO $$ BEGIN
      -- Checked first so a normal start does not take ALTER TABLE's exclusive lock
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'auth_sessions' AND column_name = 'last_activity_at') THEN
        ALTER TABLE auth_sessions ADD COLUMN last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      END IF;
    END $$;
  `);

/*
 * Idle sign-out. The admin sets the limit in security.sessionTimeout; it is read in SQL on every
 * check so a change applies at once. last_activity_at moves only when the person does something
 * (POST /auth/activity), never on token refresh, so background polling cannot keep a session alive.
 */

// The client reports activity at most every 30 seconds; the grace keeps the server from ending
// a session before the person's own countdown does
const IDLE_GRACE_MINUTES = 1;

const { min, max, default: fallback } = IDLE_TIMEOUT_MINUTES;
// The cast sits in THEN: Postgres checks a CASE's WHEN first, but not AND operands in order
const IDLE_MINUTES_SQL = `COALESCE((
  SELECT CASE WHEN value ~ '^[0-9]{1,6}$' THEN LEAST(GREATEST(CAST(value AS INT), ${min}), ${max}) END
  FROM settings WHERE category = 'security' AND key = 'sessionTimeout'
), ${fallback})`;

const IS_IDLE = `last_activity_at <= NOW() - make_interval(mins => ${IDLE_MINUTES_SQL} + ${IDLE_GRACE_MINUTES})`;
const NOT_IDLE = `NOT (${IS_IDLE})`;

/** Ends a session that went idle, so raising the limit later cannot bring it back. */
const revokeIfIdle = (sessionId: string) =>
  sequelize.query(`UPDATE auth_sessions SET revoked_at = NOW() WHERE id = :sessionId AND revoked_at IS NULL AND ${IS_IDLE}`, {
    replacements: { sessionId },
  });

/**
 * Records that the person acted and returns the idle limit in minutes for the client's countdown.
 * Null when the session has already ended, idle or otherwise.
 */
export const touchSession = async (sessionId: string) => {
  const [row] = await sequelize.query<{ minutes: number }>(
    `UPDATE auth_sessions SET last_activity_at = NOW()
     WHERE id = :sessionId AND revoked_at IS NULL AND expires_at > NOW() AND ${NOT_IDLE}
     RETURNING ${IDLE_MINUTES_SQL} AS minutes`,
    { replacements: { sessionId }, type: QueryTypes.SELECT }
  );
  if (row) return Number(row.minutes);
  await revokeIfIdle(sessionId);
  return null;
};

/** The idle limit and how long the session has been idle, without counting as activity. */
export const idleState = async (sessionId: string) => {
  const [row] = await sequelize.query<{ minutes: number; idle_seconds: number }>(
    `SELECT ${IDLE_MINUTES_SQL} AS minutes, FLOOR(EXTRACT(EPOCH FROM NOW() - last_activity_at)) AS idle_seconds
     FROM auth_sessions WHERE id = :sessionId`,
    { replacements: { sessionId }, type: QueryTypes.SELECT }
  );
  return row ? { idleTimeoutMinutes: Number(row.minutes), idleSeconds: Number(row.idle_seconds) } : null;
};

export interface SessionMeta {
  userAgent?: string;
  ip?: string;
}

export const createSession = async (userId: string, meta: SessionMeta) => {
  const id = randomUUID();
  const secret = newSecret();
  await sequelize.query(
    `INSERT INTO auth_sessions (id, user_id, secret_hash, expires_at, user_agent, ip)
     VALUES (:id, :userId, :hash, :expiresAt, :userAgent, :ip)`,
    {
      replacements: {
        id,
        userId,
        hash: hash(secret),
        expiresAt: new Date(Date.now() + config.sessionTtlMs),
        userAgent: meta.userAgent ?? null,
        ip: meta.ip ?? null,
      },
    }
  );
  return { sessionId: id, refreshToken: `${id}.${secret}` };
};

// Two tabs refreshing at once both send the same cookie; the loser is not a thief
const RACE_GRACE_SECONDS = 30;

type RotateResult =
  | { kind: 'rotated'; userId: string; sessionId: string; refreshToken: string }
  /** Lost a concurrent refresh; the winner's response already updated the shared cookie jar */
  | { kind: 'raced'; userId: string; sessionId: string }
  | null;

export const rotateSession = async (refreshToken: string): Promise<RotateResult> => {
  const [id, secret] = refreshToken.split('.');
  if (!id || !secret || !/^[0-9a-f-]{36}$/i.test(id)) return null;

  const next = newSecret();
  const current = hash(secret);
  // Atomic compare-and-swap: only one refresh with the current secret can win
  const [rotated] = await sequelize.query<{ user_id: string }>(
    `UPDATE auth_sessions
     SET previous_hash = secret_hash, secret_hash = :next, rotated_at = NOW(), last_used_at = NOW()
     WHERE id = :id AND secret_hash = :current AND revoked_at IS NULL AND expires_at > NOW() AND ${NOT_IDLE}
     RETURNING user_id`,
    { replacements: { id, next: hash(next), current }, type: QueryTypes.SELECT }
  );
  if (rotated) return { kind: 'rotated', userId: rotated.user_id, sessionId: id, refreshToken: `${id}.${next}` };

  const [raced] = await sequelize.query<{ user_id: string }>(
    `SELECT user_id FROM auth_sessions
     WHERE id = :id AND previous_hash = :current AND rotated_at > NOW() - make_interval(secs => :grace)
       AND revoked_at IS NULL AND expires_at > NOW() AND ${NOT_IDLE}`,
    { replacements: { id, current, grace: RACE_GRACE_SECONDS }, type: QueryTypes.SELECT }
  );
  if (raced) return { kind: 'raced', userId: raced.user_id, sessionId: id };

  // An older secret for a live session was copied and replayed, or the session sat idle too long:
  // either way it ends here
  await revokeSession(id);
  return null;
};

export const revokeSession = (sessionId: string) =>
  sequelize.query(`UPDATE auth_sessions SET revoked_at = NOW() WHERE id = :sessionId AND revoked_at IS NULL`, {
    replacements: { sessionId },
  });

/** Ends a person's MCP access tokens; they are a credential like a session */
export const revokeMcpTokens = (userId: string) =>
  sequelize.query(`UPDATE mcp_tokens SET revoked_at = NOW() WHERE user_id = :userId AND revoked_at IS NULL`, { replacements: { userId } });

/** Ends every session but the one given, and every MCP token, so a reset or deactivation cuts all access */
export const revokeUserSessions = async (userId: string, exceptSessionId?: string) => {
  await sequelize.query(
    `UPDATE auth_sessions SET revoked_at = NOW()
     WHERE user_id = :userId AND revoked_at IS NULL AND (CAST(:except AS UUID) IS NULL OR id <> CAST(:except AS UUID))`,
    { replacements: { userId, except: exceptSessionId ?? null } }
  );
  await revokeMcpTokens(userId);
};

export const isSessionActive = async (sessionId: string) => {
  const rows = await sequelize.query(
    `SELECT 1 FROM auth_sessions WHERE id = :sessionId AND revoked_at IS NULL AND expires_at > NOW() AND ${NOT_IDLE}`,
    { replacements: { sessionId }, type: QueryTypes.SELECT }
  );
  if (rows.length > 0) return true;
  await revokeIfIdle(sessionId);
  return false;
};

/** Ended sessions are kept a week for audit, then deleted so the table does not grow per login forever. */
export const purgeStaleSessions = () =>
  sequelize.query(
    `DELETE FROM auth_sessions
     WHERE expires_at < NOW() - INTERVAL '7 days' OR revoked_at < NOW() - INTERVAL '7 days'`
  );
