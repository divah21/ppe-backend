import type { ReportInput } from '../schemas';
import { anomaliesBriefing } from './anomalies';
import { complianceBriefing } from './compliance';
import { failuresBriefing } from './failures';
import { spendBriefing } from './spend';
import type { PromptKey } from '../prompts';
import type { BriefingBuilder } from './types';

type Briefed = Exclude<ReportInput['template'], 'custom'>;

/** Each report's title, builder and brief prompt, with the tool whose access rules decide who may run it */
export const BRIEFINGS: Record<Briefed, { title: string; build: BriefingBuilder; tool: string; prompt: PromptKey }> = {
  spend: { title: 'PPE Spend Report', build: spendBriefing, tool: 'spend', prompt: 'report.template.spend' },
  compliance: { title: 'PPE Compliance Report', build: complianceBriefing, tool: 'compliance', prompt: 'report.template.compliance' },
  failures: { title: 'PPE Failure Investigation Report', build: failuresBriefing, tool: 'failure_analytics', prompt: 'report.template.failures' },
  anomalies: { title: 'Anomaly Review', build: anomaliesBriefing, tool: 'anomaly_flags', prompt: 'report.template.anomalies' },
};

export const briefingFor = (template: ReportInput['template']) => (template === 'custom' ? null : BRIEFINGS[template]);
