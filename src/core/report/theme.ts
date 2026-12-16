import { NO_DATA, fitChart, hasData } from './chart';
import type { ActionRow, Block, ReportDoc, Section, TableColumn, Tone } from './types';

/** Colours shared by every renderer, as #rrggbb */
export const INK = '#0f172a';
export const BODY = '#1e293b';
export const MUTED = '#64748b';
export const LINE = '#e2e8f0';
export const ZEBRA = '#f8fafc';
export const GOLD = '#d4a017';
export const COVER_EYEBROW = 'PPE MANAGEMENT REPORT';
/** Text and rules on a panel in the brand colour */
export const ON_ACCENT_MUTED = '#cbd5e1';
export const ON_ACCENT_LINE = '#5b6f8a';
export const TONES: Record<Tone, { bar: string; fill: string; text: string }> = {
  neutral: { bar: '#94a3b8', fill: '#f1f5f9', text: BODY },
  good: { bar: '#15803d', fill: '#f0fdf4', text: '#14532d' },
  warn: { bar: '#d97706', fill: '#fffbeb', text: '#78350f' },
  bad: { bar: '#be123c', fill: '#fff1f2', text: '#881337' },
};
const STATUS: Record<string, string> = { open: '#be123c', 'in progress': '#d97706', ongoing: '#0e7490', closed: '#15803d' };
const PRIORITY: Record<string, string> = { high: '#be123c', medium: '#d97706', low: '#15803d' };

/** The bar colour of a KPI or callout: its tone, or the brand colour when neutral */
export const toneBar = (tone: Tone | undefined, accent: string) => (tone && tone !== 'neutral' ? TONES[tone].bar : accent);

export const capitalise = (s?: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : '');

/** "Spend **rose** sharply" as runs of plain and bold text */
export const boldRuns = (text: string) =>
  text
    .split(/(\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((p) => (p.startsWith('**') && p.endsWith('**') ? { text: p.slice(2, -2), bold: true } : { text: p, bold: false }));
export const plain = (text: string) => text.replace(/\*\*/g, '');

/** Each column's share of the table width; columns without a width split what the others leave */
export const columnShares = (columns: TableColumn[]) => {
  const set = columns.reduce((n, c) => n + (c.width ?? 0), 0);
  const unset = columns.filter((c) => !c.width).length;
  const share = unset ? Math.max(1, (columns.length - set) / unset) : 0;
  const units = columns.map((c) => c.width ?? share);
  const sum = units.reduce((a, b) => a + b, 0);
  return units.map((u) => u / sum);
};

export type TableBlock = Extract<Block, { kind: 'table' }> & { colors?: (row: number, col: number) => string | undefined };

/** An action list as a table, with status and priority in their colours */
export const actionTable = (rows: ActionRow[]): TableBlock => {
  const withPriority = rows.some((r) => r.priority);
  const columns: TableColumn[] = [
    { header: '#', width: 0.35, align: 'center' },
    { header: 'Issue', width: 2.1 },
    { header: 'Recommendation', width: 2.5 },
    { header: 'By whom', width: 1.25 },
    { header: 'By when', width: 1 },
    ...(withPriority ? [{ header: 'Priority', width: 0.8 }] : []),
    { header: 'Status', width: 0.85 },
  ];
  const status = columns.length - 1;
  return {
    kind: 'table',
    columns,
    rows: rows.map((r, i) => [String(i + 1), r.issue, r.recommendation, r.owner, r.due, ...(withPriority ? [capitalise(r.priority)] : []), capitalise(r.status ?? 'open')]),
    colors: (r, c) => (c === status ? STATUS[rows[r]!.status ?? 'open'] : withPriority && c === status - 1 && rows[r]!.priority ? PRIORITY[rows[r]!.priority!] : undefined),
  };
};

/**
 * The document as every renderer draws it: rankings folded to what a reader can take in, charts
 * with nothing to show replaced by a note, table rows the width of their header, and sections
 * left empty dropped at any depth.
 */
export const prepare = (doc: ReportDoc): ReportDoc => {
  // Rows written by a model can have more or fewer cells than the header
  const fitRow = (row: string[], n: number) => Array.from({ length: n }, (_, i) => row[i] ?? '');
  const block = (b: Block): Block => {
    if (b.kind === 'table') return { ...b, rows: b.rows.map((r) => fitRow(r, b.columns.length)), total: b.total && fitRow(b.total, b.columns.length) };
    if (b.kind !== 'chart') return b;
    return hasData(b.chart) ? { ...b, chart: fitChart(b.chart) } : { kind: 'callout', tone: 'neutral', text: `${b.chart.title}: ${NO_DATA}` };
  };
  const section = (s: Section): Section => ({ ...s, blocks: s.blocks.map(block), sections: s.sections?.map(section).filter(filled) });
  const filled = (s: Section): boolean => s.blocks.length > 0 || !!s.sections?.length;
  return { ...doc, sections: doc.sections.map(section).filter(filled) };
};
