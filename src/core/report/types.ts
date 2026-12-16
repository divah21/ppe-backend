/*
 * One document model for every report the system prints: the fixed exports, the AI-written
 * reports and anything added later. Sections are numbered when rendered (1.0, 1.1, ...), so the
 * builders only say what goes where. The web preview reads the same JSON.
 */

export type Tone = 'neutral' | 'good' | 'warn' | 'bad';

export interface Kpi {
  label: string;
  value: string;
  /** A short line under the value, e.g. "vs 12 last month" */
  note?: string;
  tone?: Tone;
}

export interface TableColumn {
  header: string;
  align?: 'left' | 'right' | 'center';
  /** Relative width; columns without one share the rest equally */
  width?: number;
}

export interface ChartSeries {
  name: string;
  values: number[];
}

export interface Chart {
  kind: 'bar' | 'stacked' | 'line' | 'donut';
  title: string;
  categories: string[];
  series: ChartSeries[];
  /** Printed after values, e.g. "USD" or "units" */
  unit?: string;
  /** Bars run sideways, which suits long labels */
  horizontal?: boolean;
}

export type ActionStatus = 'open' | 'in progress' | 'closed' | 'ongoing';

export interface ActionRow {
  issue: string;
  recommendation: string;
  owner: string;
  due: string;
  status?: ActionStatus;
  priority?: 'high' | 'medium' | 'low';
}

export type Block =
  /** Inline **bold** is allowed */
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullets'; items: string[]; numbered?: boolean }
  | { kind: 'kpis'; items: Kpi[] }
  | { kind: 'table'; columns: TableColumn[]; rows: string[][]; total?: string[]; source?: string }
  /** svg is filled in only for the web preview */
  | { kind: 'chart'; chart: Chart; source?: string; svg?: string }
  | { kind: 'actions'; rows: ActionRow[] }
  | { kind: 'callout'; tone: Tone; title?: string; text: string };

export interface Section {
  /** Stable key a builder and the AI narrative agree on, e.g. "spend.department" */
  id?: string;
  title: string;
  blocks: Block[];
  sections?: Section[];
}

export interface ReportDoc {
  title: string;
  /** What and when the report covers, e.g. "1 Nov 2026 to 30 Nov 2026 · Whole site" */
  subtitle?: string;
  /** Document control lines shown under the title: prepared by, scope, reference */
  meta?: Array<{ label: string; value: string }>;
  sections: Section[];
  /** "Written with AI from system data" and the like, printed small under the title */
  notice?: string;
  orientation?: 'portrait' | 'landscape';
}

/** Who the report is from, read from Settings so each deployment prints its own */
export interface Brand {
  organisation: string;
  site: string;
  /** One entry per printed line */
  address: string[];
  footer: string;
  /** Hex colour for headings, table headers and the first chart series */
  accent: string;
  currency: string;
  logo: { data: Buffer; type: 'image/png' | 'image/jpeg' } | null;
}
