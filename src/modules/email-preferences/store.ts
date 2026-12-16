import { QueryTypes } from 'sequelize';
import { sequelize } from '../../core/db';

export const EMAIL_KINDS = ['approvals', 'rejected', 'issued', 'moves'] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

const LABELS: Record<EmailKind, string> = {
  approvals: 'Requests waiting for my approval',
  rejected: 'Requests that are rejected',
  issued: 'PPE issued or ready to collect',
  moves: 'Employees moving between departments',
};

export const emailPreferences = async (userId: string) => {
  const muted = await sequelize.query<{ kind: string }>(`SELECT kind FROM email_mutes WHERE user_id = :userId`, {
    replacements: { userId },
    type: QueryTypes.SELECT,
  });
  const off = new Set(muted.map((m) => m.kind));
  return EMAIL_KINDS.map((kind) => ({ kind, label: LABELS[kind], emailed: !off.has(kind) }));
};

export const setEmailPreference = async (userId: string, kind: EmailKind, emailed: boolean) => {
  await sequelize.query(
    emailed
      ? `DELETE FROM email_mutes WHERE user_id = :userId AND kind = :kind`
      : `INSERT INTO email_mutes (user_id, kind) VALUES (:userId, :kind) ON CONFLICT DO NOTHING`,
    { replacements: { userId, kind } }
  );
  return emailPreferences(userId);
};
