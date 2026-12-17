import { createHash, randomBytes } from 'node:crypto';
import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize } from './db';

/*
 * One-time links that let a person set their password: an invite for a new account, or a
 * reset. The link carries 32 random bytes; only their SHA-256 is stored, so a database leak
 * gives no usable links. A token works once, until it expires, and issuing a new one for the
 * same person cancels any they had not used.
 */

export type TokenPurpose = 'invite' | 'reset';

export const INVITE_TTL_HOURS = 72;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Idempotent bootstrap, mirrored by migration 20261204000000-create-password-tokens. */
export const ensurePasswordTokenTable = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS password_tokens (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose VARCHAR(10) NOT NULL CHECK (purpose IN ('invite', 'reset')),
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS password_tokens_user_id_idx ON password_tokens (user_id);
  `);

/** Cancels every link the person has not used yet. */
export const revokePasswordTokens = (userId: string, transaction?: Transaction) =>
  sequelize.query(
    `UPDATE password_tokens SET revoked_at = NOW() WHERE user_id = :userId AND consumed_at IS NULL AND revoked_at IS NULL`,
    { replacements: { userId }, transaction }
  );

export const issuePasswordToken = async (
  userId: string,
  purpose: TokenPurpose,
  ttlHours: number,
  createdBy: string | null,
  transaction?: Transaction
) => {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
  await revokePasswordTokens(userId, transaction);
  await sequelize.query(
    `INSERT INTO password_tokens (user_id, purpose, token_hash, expires_at, created_by)
     VALUES (:userId, :purpose, :hash, :expiresAt, :createdBy)`,
    { replacements: { userId, purpose, hash: hash(token), expiresAt, createdBy }, transaction }
  );
  return { token, expiresAt };
};

interface LiveToken {
  user_id: string;
  purpose: TokenPurpose;
  expires_at: Date;
}

const LIVE = `token_hash = :hash AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`;

/** The usable token's owner and purpose, or null when it is unknown, used, cancelled or expired. */
export const findPasswordToken = async (token: string, transaction?: Transaction) => {
  const [row] = await sequelize.query<LiveToken>(`SELECT user_id, purpose, expires_at FROM password_tokens WHERE ${LIVE}`, {
    replacements: { hash: hash(token) },
    type: QueryTypes.SELECT,
    transaction,
  });
  return row ?? null;
};

/** Marks the token used. Atomic, so two submissions of one link cannot both succeed. */
export const consumePasswordToken = async (token: string, transaction: Transaction) => {
  const [row] = await sequelize.query<LiveToken>(
    `UPDATE password_tokens SET consumed_at = NOW() WHERE ${LIVE} RETURNING user_id, purpose, expires_at`,
    { replacements: { hash: hash(token) }, type: QueryTypes.SELECT, transaction }
  );
  return row ?? null;
};

/** SQL for the expiry of a user's open link of one purpose, for list queries. `userCol` must be a trusted column reference. */
export const openLinkSql = (userCol: string, purpose: TokenPurpose) =>
  `(SELECT MAX(pt.expires_at) FROM password_tokens pt
    WHERE pt.user_id = ${userCol} AND pt.purpose = '${purpose}' AND pt.consumed_at IS NULL AND pt.revoked_at IS NULL)`;

/**
 * Spent links are kept a month for audit, then deleted. An unused invite stays, even expired,
 * because it is what marks the account as still waiting to be set up.
 */
export const purgeStalePasswordTokens = () =>
  sequelize.query(
    `DELETE FROM password_tokens
     WHERE (consumed_at IS NOT NULL OR revoked_at IS NOT NULL OR purpose = 'reset')
       AND GREATEST(expires_at, COALESCE(consumed_at, expires_at), COALESCE(revoked_at, expires_at)) < NOW() - INTERVAL '30 days'`
  );
