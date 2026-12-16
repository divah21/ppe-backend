import type Anthropic from '@anthropic-ai/sdk';
import { notify } from '../notifications/store';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../core/db';
import { AppError } from '../../core/errors';
import { settingValue } from '../settings/service';

export const CHAT_MODEL = 'claude-haiku-5-5';
export const REPORT_MODEL = 'claude-sonnet-5-5';

// USD per million tokens; cache writes cost 1.25x input and cache reads a tenth of it unless listed
type Price = { input: number; output: number; cacheRead?: number; long?: { over: number; input: number; output: number } };
const REPORT_PRICE: Price = { input: 2, output: 10, cacheRead: 0.1 };
const PRICES: Record<string, Price> = {
  // Haiku charges five times as much once a prompt passes 100K tokens
  [CHAT_MODEL]: { input: 0.1, output: 0.5, long: { over: 100_000, input: 0.5, output: 2.5 } },
  [REPORT_MODEL]: REPORT_PRICE,
};

type Usage = Pick<Anthropic.Usage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'>;

const tokens = (u: Usage) => ({
  input: u.input_tokens,
  output: u.output_tokens,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
});

export const costOf = (model: string, u: Usage) => {
  const listed = PRICES[model] ?? REPORT_PRICE;
  const { cacheRead, cacheWrite } = tokens(u);
  const p = listed.long && u.input_tokens + cacheRead + cacheWrite > listed.long.over ? { ...listed, ...listed.long } : listed;
  return (u.input_tokens * p.input + cacheWrite * p.input * 1.25 + cacheRead * (p.cacheRead ?? p.input / 10) + u.output_tokens * p.output) / 1_000_000;
};

export const recordUsage = (userId: string, kind: 'chat' | 'report', model: string, u: Usage) =>
  sequelize.query(
    `INSERT INTO ai_usage (user_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES (:userId, :kind, :model, :input, :output, :cacheRead, :cacheWrite, :cost)`,
    {
      replacements: { userId, kind, model, ...tokens(u), cost: costOf(model, u) },
    },
  );

const MONTH = `created_at >= date_trunc('month', NOW())`;

/** This month's spend for the person and the site, against their budgets */
export const budgetStatus = async (userId: string) => {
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

export const assertWithinBudget = async (userId: string) => {
  const b = await budgetStatus(userId);
  if (b.spentUsd >= b.budgetUsd) throw new AppError('LIMIT_REACHED', 'You have used this month’s AI budget. It resets on the 1st, or an admin can raise it.');
  if (b.siteSpentUsd >= b.siteBudgetUsd) throw new AppError('LIMIT_REACHED', 'The site has used this month’s AI budget. It resets on the 1st, or an admin can raise it.');
  return b;
};

/** Spend per person this month, for admins */
export const usageByUser = () =>
  sequelize.query<{ user_id: string; name: string; ai_enabled: boolean; requests: string; cost: string }>(
    `SELECT u.id AS user_id, COALESCE(e."firstName" || ' ' || e."lastName", u.username) AS name, u.ai_enabled,
            COUNT(a.id) AS requests, COALESCE(SUM(a.cost_usd), 0) AS cost
       FROM users u
       LEFT JOIN employees e ON e.id = u.employee_id
       LEFT JOIN ai_usage a ON a.user_id = u.id AND a.${MONTH}
      WHERE u.ai_enabled OR a.id IS NOT NULL
      GROUP BY u.id, e."firstName", e."lastName", u.username, u.ai_enabled
      ORDER BY cost DESC, name`,
    { type: QueryTypes.SELECT },
  );
