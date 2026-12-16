import { notify } from '../notifications/store';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../core/db';
import { AppError } from '../../core/errors';
import { settingValue } from '../settings/service';
import { hasClaude, hasFree, type Turn } from './providers';

/** Every model call is logged, free ones at no cost, so admins can see who uses Abi */
export const recordUsage = (userId: string, kind: 'chat' | 'report', turn: Turn) =>
  sequelize.query(
    `INSERT INTO ai_usage (user_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES (:userId, :kind, :model, :input, :output, :cacheRead, :cacheWrite, :cost)`,
    { replacements: { userId, kind, model: turn.model, ...turn.usage, cost: turn.costUsd } },
  );

const MONTH = `created_at >= date_trunc('month', NOW())`;

const NO_PAID = { spentUsd: 0, budgetUsd: 0, siteSpentUsd: 0, siteBudgetUsd: 0 };

/** This month's paid spend for the person and the site, against their budgets; nothing to add up without Claude */
export const budgetStatus = async (userId: string): Promise<typeof NO_PAID> => {
  if (!hasClaude()) return NO_PAID;
  const [[spent], userBudget, siteBudget] = await Promise.all([
    sequelize.query<{ mine: string; site: string }>(
      `SELECT COALESCE(SUM(cost_usd) FILTER (WHERE user_id = :userId), 0) AS mine, COALESCE(SUM(cost_usd), 0) AS site FROM ai_usage WHERE ${MONTH}`,
      { replacements: { userId }, type: QueryTypes.SELECT },
    ),
    settingValue('features', 'aiUserMonthlyBudget'),
    settingValue('features', 'aiSiteMonthlyBudget'),
  ]);
  return {
    spentUsd: Number(spent?.mine ?? 0),
    budgetUsd: Number(userBudget),
    siteSpentUsd: Number(spent?.site ?? 0),
    siteBudgetUsd: Number(siteBudget),
  };
};

export const WARN_AT = 0.8;

/** Tells the person, once a month, that they have passed 80% of their AI budget. */
export const warnNearBudget = (userId: string, spentUsd: number, budgetUsd: number) =>
  notify(
    [userId],
    {
      type: 'ai.budget',
      title: `You have used ${Math.min(100, Math.round((spentUsd / budgetUsd) * 100))}% of this month's AI budget`,
      body: 'It resets on the 1st, or an admin can raise it.',
      link: '/v2/assistant',
    },
    null,
    'month'
  );

/** Paid models are only used while both the person's and the site's paid budgets have money left */
export const paidAllowed = (b: typeof NO_PAID) => b.spentUsd < b.budgetUsd && b.siteSpentUsd < b.siteBudgetUsd;

/** Without free models, a spent (or zero) paid budget means Abi cannot answer at all */
export const assertCanAnswer = async (userId: string) => {
  const b = await budgetStatus(userId);
  if (!hasFree() && !paidAllowed(b)) {
    throw new AppError('LIMIT_REACHED', 'Abi has no free models set up and the paid AI budget is used up. An admin can raise it in Settings.');
  }
  return b;
};

/** Spend per person this month, for admins */
export const usageByUser = () =>
  sequelize.query<{ user_id: string; name: string; ai_enabled: boolean; requests: string; cost: string }>(
    `SELECT u.id AS user_id, COALESCE(e."firstName" || ' ' || e."lastName", u.username) AS name, u.ai_enabled OR r.name = 'admin' AS ai_enabled,
            COUNT(a.id) AS requests, COALESCE(SUM(a.cost_usd), 0) AS cost
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN employees e ON e.id = u.employee_id
       LEFT JOIN ai_usage a ON a.user_id = u.id AND a.${MONTH}
      WHERE u.ai_enabled OR (r.name = 'admin' AND u.is_active) OR a.id IS NOT NULL
      GROUP BY u.id, e."firstName", e."lastName", u.username, u.ai_enabled, r.name
      ORDER BY cost DESC, name`,
    { type: QueryTypes.SELECT },
  );
