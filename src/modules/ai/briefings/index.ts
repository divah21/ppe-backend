import type { ReportInput } from '../schemas';
import { anomaliesBriefing } from './anomalies';
import { complianceBriefing } from './compliance';
import { failuresBriefing } from './failures';
import { BRIEFS } from './prompts';
import { spendBriefing } from './spend';
import type { BriefingBuilder } from './types';

type Briefed = Exclude<ReportInput['template'], 'custom'>;

/** Each report's title, builder and brief, with the tool whose access rules decide who may run it */
export const BRIEFINGS: Record<Briefed, { title: string; build: BriefingBuilder; tool: string; brief: string }> = {
  spend: { title: 'PPE Spend Report', build: spendBriefing, tool: 'spend', brief: BRIEFS.spend },
  compliance: { title: 'PPE Compliance Report', build: complianceBriefing, tool: 'compliance', brief: BRIEFS.compliance },
  failures: { title: 'PPE Failure Investigation Report', build: failuresBriefing, tool: 'failure_analytics', brief: BRIEFS.failures },
  anomalies: { title: 'Anomaly Review', build: anomaliesBriefing, tool: 'anomaly_flags', brief: BRIEFS.anomalies },
};

export const briefingFor = (template: ReportInput['template']) => (template === 'custom' ? null : BRIEFINGS[template]);
