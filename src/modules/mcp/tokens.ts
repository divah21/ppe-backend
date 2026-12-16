import { QueryTypes } from 'sequelize';
import { sequelize } from '../../core/db';
import { conflict, notFound } from '../../core/errors';
import { hash, newSecret } from '../../core/sessions';

/*
 * Personal access tokens for MCP clients. Only a SHA-256 hash is stored; the token itself is
 * shown once, when it is created.
 */
const PREFIX = 'ppe_pat_';
/** How much of a token is kept to tell tokens apart */
export const SHOWN = PREFIX.length + 4;
const MAX_ACTIVE = 5;

const COLUMNS = 'id, name, prefix, last_used_at, created_at';
type TokenRow = { id: string; name: string; prefix: string; last_used_at: Date | null; created_at: Date };
const toToken = (r: TokenRow) => ({ id: r.id, name: r.name, prefix: r.prefix, lastUsedAt: r.last_used_at, createdAt: r.created_at });

export const listTokens = async (userId: string) =>
  (
    await sequelize.query<TokenRow>(`SELECT ${COLUMNS} FROM mcp_tokens WHERE user_id = :userId AND revoked_at IS NULL ORDER BY created_at DESC`, {
      replacements: { userId },
      type: QueryTypes.SELECT,
    })
  ).map(toToken);

export const createToken = async (userId: string, name: string) => {
  const [active] = await sequelize.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM mcp_tokens WHERE user_id = :userId AND revoked_at IS NULL`, {
    replacements: { userId },
    type: QueryTypes.SELECT,
  });
  if (active!.n >= MAX_ACTIVE) throw conflict(`You can have up to ${MAX_ACTIVE} tokens. Revoke one you no longer use first.`);
  const token = `${PREFIX}${newSecret(24)}`;
  const [row] = await sequelize.query<TokenRow>(
    `INSERT INTO mcp_tokens (user_id, name, token_hash, prefix) VALUES (:userId, :name, :hash, :prefix) RETURNING ${COLUMNS}`,
    { replacements: { userId, name, hash: hash(token), prefix: token.slice(0, SHOWN) }, type: QueryTypes.SELECT },
  );
  return { ...toToken(row!), token };
};

export const revokeToken = async (userId: string, id: string) => {
  const [, count] = await sequelize.query(`UPDATE mcp_tokens SET revoked_at = NOW() WHERE id = :id AND user_id = :userId AND revoked_at IS NULL`, {
    replacements: { id, userId },
    type: QueryTypes.UPDATE,
  });
  if (!count) throw notFound('Token');
};

/** The owner of a live token. Last use is shown by day, so it is written at most hourly. */
export const tokenOwner = async (token: string) => {
  if (!token.startsWith(PREFIX)) return null;
  const [row] = await sequelize.query<{ id: string; user_id: string }>(
    `WITH t AS (SELECT id, user_id, last_used_at FROM mcp_tokens WHERE token_hash = :hash AND revoked_at IS NULL),
          seen AS (UPDATE mcp_tokens SET last_used_at = NOW()
                    WHERE id IN (SELECT id FROM t WHERE last_used_at IS NULL OR last_used_at < NOW() - INTERVAL '1 hour'))
     SELECT id, user_id FROM t`,
    { replacements: { hash: hash(token) }, type: QueryTypes.SELECT },
  );
  return row ? { tokenId: row.id, userId: row.user_id } : null;
};
