import type { AuthContext } from '../../../core/auth';
import type { ActionRow, Section } from '../../../core/report';

export interface BriefingInput {
  from: string;
  to: string;
}

/**
 * A report's figures, computed by the system before Abi writes a word. `facts` is the compact
 * version Abi reads; `sections` hold every table and chart already in place.
 */
export interface Briefing {
  sections: Section[];
  facts: Record<string, unknown>;
  /** What the figures cover when that is not simply the chosen dates */
  subtitle?: string;
}

export type BriefingBuilder = (auth: AuthContext, input: BriefingInput, currency: string) => Promise<Briefing>;

/** What Abi adds: words only, keyed to the sections the builder made */
export interface Narrative {
  summary: string;
  analysis: Record<string, string>;
  observations: string[];
  actions: ActionRow[];
  focus: string[];
}
