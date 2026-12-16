import type { Block, ReportDoc, Section } from './types';

/*
 * Turns the markdown a model writes into report sections: ## headings become sections, ### become
 * subsections, and paragraphs, lists and tables become blocks. The leading # title is dropped
 * because the report header already shows it. Text before the first heading becomes an
 * "Overview" section.
 */

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const NUMBER = /^-?[\d,.\s]+%?$|^[A-Z]{3}\s?-?[\d,.]+$/;

export const markdownBlocks = (md: string): Block[] => {
  const blocks: Block[] = [];
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: 'paragraph', text: para.join(' ') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (!line.trim() || /^\s*(-{3,}|\*{3,})\s*$/.test(line)) flush();
    else if (bullet || numbered) {
      flush();
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const m = (numbered ? NUMBERED : BULLET).exec(lines[i] ?? '');
        if (!m) break;
        items.push(m[1]!);
      }
      i--;
      blocks.push({ kind: 'bullets', items, numbered: !!numbered });
    } else if (line.trim().startsWith('|')) {
      flush();
      const rows: string[][] = [];
      for (; i < lines.length && (lines[i] ?? '').trim().startsWith('|'); i++) {
        if (!/^\s*\|?\s*:?-{2,}/.test(lines[i]!)) rows.push(cells(lines[i]!));
      }
      i--;
      const [head = [], ...body] = rows;
      // Numeric columns are right-aligned, like the system's own tables
      const columns = head.map((h, c) => ({ header: h.replace(/\*\*/g, ''), align: body.length && body.every((r) => !r[c] || NUMBER.test(r[c]!.replace(/\*\*/g, ''))) ? ('right' as const) : undefined }));
      const totalAt = body.findIndex((r) => /^\**total\**$/i.test(r[0] ?? ''));
      blocks.push({ kind: 'table', columns, rows: totalAt >= 0 ? body.filter((_, j) => j !== totalAt) : body, total: totalAt >= 0 ? body[totalAt] : undefined });
    } else if (/^\s*\*[^*].*\*\s*$/.test(line) && /source/i.test(line)) {
      flush();
      // "*Source: ...*" under a table becomes that table's source line
      const last = blocks.at(-1);
      const text = line.trim().replace(/^\*|\*$/g, '').replace(/^source:\s*/i, '');
      if (last?.kind === 'table') last.source = text;
      else blocks.push({ kind: 'paragraph', text });
    } else para.push(line.trim());
  }
  flush();
  return blocks;
};

export const markdownSections = (md: string): Section[] => {
  const sections: Section[] = [];
  let top: Section | null = null;
  let sub: Section | null = null;
  let buffer: string[] = [];
  const flush = () => {
    const blocks = markdownBlocks(buffer.join('\n'));
    buffer = [];
    if (!blocks.length) return;
    const target = sub ?? top;
    if (target) target.blocks.push(...blocks);
    else sections.push((top = { title: 'Overview', blocks }));
  };
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (!h) {
      buffer.push(line);
      continue;
    }
    flush();
    const title = h[2]!.replace(/\*\*/g, '').replace(/^\d+(\.\d+)*\.?\s+/, '').trim();
    if (h[1]!.length === 1) continue;
    if (h[1]!.length === 2) {
      top = { title, blocks: [] };
      sub = null;
      sections.push(top);
    } else {
      sub = { title, blocks: [] };
      if (!top) sections.push((top = { title: 'Overview', blocks: [] }));
      (top.sections ??= []).push(sub);
    }
  }
  flush();
  return sections.filter((s) => s.blocks.length || s.sections?.length);
};

const row = (cells: string[]) => `| ${cells.map((c) => c.replace(/\|/g, '/')).join(' | ')} |`;

/** The document as markdown, for screens and clients that only show text; charts become their data */
export const toMarkdown = (doc: ReportDoc): string => {
  const out: string[] = [`# ${doc.title}`];
  if (doc.subtitle) out.push(`*${doc.subtitle}*`);
  const table = (header: string[], rows: string[][], align: ('left' | 'right' | 'center' | undefined)[] = []) =>
    [row(header), row(header.map((_, i) => (align[i] === 'right' ? '---:' : '---'))), ...rows.map(row)].join('\n');
  const block = (b: Block) => {
    if (b.kind === 'paragraph') out.push(b.text);
    else if (b.kind === 'bullets') out.push(b.items.map((t, i) => `${b.numbered ? `${i + 1}.` : '-'} ${t}`).join('\n'));
    else if (b.kind === 'kpis') out.push(b.items.map((k) => `- **${k.label}:** ${k.value}${k.note ? ` (${k.note})` : ''}`).join('\n'));
    else if (b.kind === 'table') out.push(table(b.columns.map((c) => c.header), b.total ? [...b.rows, b.total.map((c) => (c ? `**${c}**` : c))] : b.rows, b.columns.map((c) => c.align)));
    else if (b.kind === 'chart') {
      const { chart } = b;
      out.push(`**${chart.title}${chart.unit ? ` (${chart.unit})` : ''}**`);
      out.push(table(['', ...chart.series.map((s) => s.name)], chart.categories.map((c, i) => [c, ...chart.series.map((s) => String(s.values[i] ?? ''))]), ['left', ...chart.series.map(() => 'right' as const)]));
    } else if (b.kind === 'actions')
      out.push(table(['Issue', 'Recommendation', 'By whom', 'By when', 'Priority'], b.rows.map((a) => [a.issue, a.recommendation, a.owner, a.due, a.priority ?? ''])));
    else out.push(`> ${b.title ? `**${b.title}:** ` : ''}${b.text}`);
    if ((b.kind === 'table' || b.kind === 'chart') && b.source) out.push(`*Source: ${b.source}*`);
  };
  const section = (s: Section, depth: number) => {
    out.push(`${'#'.repeat(depth)} ${s.title}`);
    s.blocks.forEach(block);
    s.sections?.forEach((c) => section(c, depth + 1));
  };
  doc.sections.forEach((s) => section(s, 2));
  if (doc.notice) out.push(`*${doc.notice}*`);
  return out.join('\n\n');
};
