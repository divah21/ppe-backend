import { randomBytes, randomInt } from 'node:crypto';
import type { AuthContext } from '../../core/auth';
import { inTransaction, models } from '../../core/db';
import { conflict, notFound } from '../../core/errors';
import { logger } from '../../core/logger';
import { INVITE_TTL_HOURS, findPasswordToken, issuePasswordToken, revokePasswordTokens, type TokenPurpose } from '../../core/password-tokens';
import { getCategory } from '../settings/service';

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const mail = require('../../../helpers/email_helper');

/** Why an account got a temporary password instead of an emailed link. */
export type TemporaryReason = 'noEmail' | 'emailDisabled' | 'sendFailed' | 'requested';

export type Access =
  | { method: 'link'; purpose: TokenPurpose; email: string; expiresAt: Date }
  | { method: 'temporary'; reason: TemporaryReason; temporaryPassword: string };

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

/** 12 random characters in groups of four, always mixing letters and digits. */
export const temporaryPassword = (): string => {
  const chars = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  if (!/[0-9]/.test(chars) || !/[A-Za-z]/.test(chars)) return temporaryPassword();
  return chars.match(/.{4}/g)!.join('-');
};

/** A bcrypt hash of 32 random bytes nobody keeps: the account cannot sign in until a link sets a password. */
export const unusablePassword = () => randomBytes(32).toString('base64url');

const settingValues = async () => {
  const [notifications, users] = await Promise.all([getCategory('notifications'), getCategory('users')]);
  const value = (group: typeof users, key: string) => group.settings.find((s) => s.key === key)?.value;
  return {
    emailOn: value(notifications, 'emailNotifications') !== false,
    welcomeOn: value(users, 'welcomeEmailEnabled') !== false,
    resetHours: Number(value(users, 'passwordResetExpiry')) || 24,
  };
};

const contactFor = (actor: AuthContext) => {
  const employee = actor.user.employee;
  const name = employee ? `${employee.firstName} ${employee.lastName}` : (actor.user.username as string);
  return employee?.email ? `${name} (${employee.email})` : name;
};

/** Sets a temporary password to hand over in person, cancelling any open link. */
export const setTemporary = (userId: string, reason: TemporaryReason) =>
  inTransaction(async (t): Promise<Access> => {
    const row = await models.User.findByPk(userId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!row) throw notFound('User');
    const password = temporaryPassword();
    await revokePasswordTokens(userId, t);
    await row.update({ passwordHash: password, mustChangePassword: true }, { transaction: t });
    return { method: 'temporary', reason, temporaryPassword: password };
  });

/**
 * Gives someone a way into their account: a one-time set-password link by email when they have
 * an address and email is on, otherwise a temporary password the administrator passes on. With
 * `fallback: false` a link is the only acceptable outcome and its absence is an error.
 */
export const deliverAccess = async (
  actor: AuthContext,
  userId: string,
  purpose: TokenPurpose,
  { fallback = true, temporary = false }: { fallback?: boolean; temporary?: boolean } = {}
): Promise<Access> => {
  const user = await models.User.findByPk(userId, {
    include: [{ model: models.Employee, as: 'employee', attributes: ['firstName', 'lastName', 'email'] }],
  });
  if (!user) throw notFound('User');
  if (!user.isActive) throw conflict('This account is inactive. Activate it first.');
  if (temporary) return setTemporary(user.id, 'requested');

  const settings = await settingValues();
  const email = (user.employee?.email as string | null | undefined)?.trim();
  const blocked: TemporaryReason | null = !email
    ? 'noEmail'
    : !settings.emailOn || (purpose === 'invite' && !settings.welcomeOn)
      ? 'emailDisabled'
      : null;
  if (!email || blocked) {
    if (!fallback) {
      throw conflict(blocked === 'noEmail' ? 'This employee has no email address' : 'Account emails are turned off in Settings');
    }
    return setTemporary(user.id, blocked ?? 'noEmail');
  }

  // Locking the user serialises concurrent sends, so only the newest link stays open
  const { token, expiresAt } = await inTransaction(async (t) => {
    await models.User.findByPk(user.id, { attributes: ['id'], transaction: t, lock: t.LOCK.UPDATE });
    return issuePasswordToken(user.id, purpose, purpose === 'invite' ? INVITE_TTL_HOURS : settings.resetHours, actor.userId, t);
  });

  // In the fragment, so the token never reaches a server log or a Referer header
  const sent = await mail.sendPasswordLinkEmail(purpose, {
    to: email,
    name: user.employee ? `${user.employee.firstName} ${user.employee.lastName}` : user.username,
    username: user.username,
    url: `${mail.FRONTEND_URL}/v2/set-password#token=${token}`,
    expiresAt,
    contact: contactFor(actor),
  });
  if (!sent?.success) {
    logger.warn({ userId: user.id, purpose }, 'Set-password email was not sent');
    // Without a fallback the current password is left alone; the unsent link is useless to anyone
    if (!fallback) throw conflict('The email could not be sent. Try again later.');
    return setTemporary(user.id, 'sendFailed');
  }
  // Only once the link is on its way does any old or temporary password stop working. If the link
  // was used or replaced meanwhile, the password set since then must be kept.
  await inTransaction(async (t) => {
    const row = await models.User.findByPk(user.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (row && (await findPasswordToken(token, t))) {
      await row.update({ passwordHash: unusablePassword(), mustChangePassword: true }, { transaction: t });
    }
  });
  return { method: 'link', purpose, email, expiresAt };
};
