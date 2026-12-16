import { z } from 'zod';
import { listQuery } from '../../core/http';
import { RULES } from './rules';

export const ANOMALY_STATUSES = ['open', 'actioned', 'dismissed'] as const;
export const SEVERITIES = ['low', 'medium', 'high'] as const;
/** What SHEQ decided; "no-action" dismisses the flag, every other decision marks it actioned */
export const DECISIONS = ['quarantine-batch', 'supplier-claim', 'retrain', 'change-frequency', 'change-product', 'investigate', 'no-action'] as const;

const RULE_IDS = RULES.map((r) => r.id) as [string, ...string[]];

export const anomalyListQuery = listQuery(['lastSeen', 'severity'], {
  status: z.enum(ANOMALY_STATUSES).optional(),
  rule: z.enum(RULE_IDS).optional(),
  severity: z.enum(SEVERITIES).optional(),
});
export type AnomalyListQuery = z.infer<typeof anomalyListQuery>;

export const decisionBody = z.object({
  decision: z.enum(DECISIONS),
  note: z.string().trim().min(3, 'Say what was decided and why').max(1000),
});
export type DecisionInput = z.infer<typeof decisionBody>;
