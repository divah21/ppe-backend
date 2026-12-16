import { chartHeight, chartSvg } from './chart';
import { BODY, COVER_EYEBROW, GOLD, INK, LINE, MUTED, ON_ACCENT_LINE, ON_ACCENT_MUTED, TONES, ZEBRA, actionTable, boldRuns, columnShares, plain, prepare, toneBar, type TableBlock } from './theme';
import type { Block, Brand, Chart, Kpi, ReportDoc, Section, Tone } from './types';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const SVGtoPDF = require('svg-to-pdfkit');

/* eslint-disable @typescript-eslint/no-explicit-any */
type Doc = any;

// The built-in PDF fonts only cover Latin-1, so common symbols are spelled out rather than lost
const SYMBOLS: Record<string, string> = { '≤': '<=', '≥': '>=', '→': '->', '←': '<-', '✓': 'Yes', '✔': 'Yes', '✗': 'No', '≈': '~', '−': '-', '•': '•', '…': '...' };
const safe = (s: string) =>
  s
    .replace(/[≤≥→←✓✔✗≈−…]/g, (c) => SYMBOLS[c] ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    // A soft hyphen would let a line break inside a word
    .replace(/\u00ad/g, '')
    .replace(/[^\x00-\xff•]/g, '');

const flat = (text: string) => plain(safe(text));
const BODY_SIZE = 10.5;
const safeChart = (c: Chart): Chart => ({ ...c, title: safe(c.title), unit: c.unit && safe(c.unit), categories: c.categories.map(safe), series: c.series.map((x) => ({ ...x, name: safe(x.name) })) });

class Writer {
  doc: Doc;
  left: number;
  width: number;
  /** Opened once so every page refers to the same embedded image */
  logoImage: unknown = null;

  constructor(
    readonly report: ReportDoc,
    readonly brand: Brand,
  ) {
    this.doc = new PDFDocument({
      size: 'A4',
      layout: report.orientation ?? 'portrait',
      margins: { top: 64, bottom: 64, left: 48, right: 48 },
      bufferPages: true,
      info: { Title: report.title, Author: brand.organisation, Creator: `${brand.organisation} PPE System` },
    });
    this.left = this.doc.page.margins.left;
    this.width = this.doc.page.width - this.left - this.doc.page.margins.right;
    try {
      this.logoImage = brand.logo ? this.doc.openImage(brand.logo.data) : null;
    } catch {
      // An unreadable logo should not stop the report
    }
  }

  logo(x: number, y: number, fit: [number, number]) {
    if (this.logoImage) this.doc.image(this.logoImage, x, y, { fit });
    return !!this.logoImage;
  }

  newPage() {
    this.doc.addPage();
    this.doc.y = this.doc.page.margins.top;
    return this.doc.y as number;
  }

  source(text?: string) {
    if (text) this.doc.font('Helvetica-Oblique').fontSize(7.8).fillColor(MUTED).text(`Source: ${safe(text)}`, { width: this.width });
    this.doc.moveDown(0.8);
  }

  get bottom() {
    return this.doc.page.height - this.doc.page.margins.bottom;
  }

  /** Starts a new page unless `height` still fits */
  room(height: number) {
    if (this.doc.y + height > this.bottom) this.newPage();
  }

  /**
   * Justified lines of text with **bold** runs, laid out word by word because pdfkit, given runs of
   * mixed fonts, puts a whole line's extra space at the join between them. A blank line is an
   * empty entry.
   */
  lines(text: string, size: number, width: number) {
    const font = (bold: boolean) => this.doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
    // A word is the text between spaces; a bold run can start or end inside one, as in "**87%**."
    type Word = { parts: Array<{ text: string; bold: boolean }>; width: number };
    const space = font(false).widthOfString(' ');
    const out: Array<{ words: Word[]; justify: boolean }> = [];
    let line: Word[] = [];
    let used = 0;
    let word: Word = { parts: [], width: 0 };
    const endLine = (justify: boolean) => {
      out.push({ words: line, justify: justify && line.length > 1 });
      line = [];
      used = 0;
    };
    const endWord = () => {
      if (!word.parts.length) return;
      if (line.length && used + space + word.width > width) endLine(true);
      used += (line.length ? space : 0) + word.width;
      line.push(word);
      word = { parts: [], width: 0 };
    };
    boldRuns(safe(text).replace(/\r/g, '')).forEach(({ text: run, bold }) =>
      run.split(/( +|\n)/).forEach((piece) => {
        if (piece === '\n') {
          endWord();
          endLine(false);
        } else if (/^ +$/.test(piece)) endWord();
        else if (piece) {
          word.parts.push({ text: piece, bold });
          word.width += font(bold).widthOfString(piece);
        }
      }),
    );
    endWord();
    if (line.length) endLine(false);
    return { lines: out, space, lineHeight: font(false).currentLineHeight(true) + 3 };
  }

  rich(text: string, size: number, width: number, color = BODY) {
    const { doc } = this;
    const { lines, space, lineHeight } = this.lines(text, size, width);
    const left = doc.x;
    lines.forEach(({ words, justify }) => {
      if (doc.y + lineHeight > this.bottom) this.newPage();
      const gap = justify ? (width - words.reduce((n, w) => n + w.width, 0)) / (words.length - 1) : space;
      let x = left;
      words.forEach((w) => {
        doc.x = x;
        w.parts.forEach((p) => doc.font(p.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color).text(p.text, doc.x, doc.y, { lineBreak: false }));
        x += w.width + gap;
      });
      doc.y += lineHeight;
    });
    doc.x = left;
  }

  /** A page of its own: the logo and organisation above, the title in the middle, document control below */
  cover() {
    const { doc, brand, report } = this;
    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const top = 56;
    const logoW = this.logo(this.left, top, [190, 84]) ? 206 : 0;
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(safe(brand.organisation), this.left + logoW, top + 4, { width: this.width - logoW, align: 'right' });
    doc.font('Helvetica').fontSize(9).fillColor(MUTED);
    [brand.site, ...brand.address].filter(Boolean).forEach((l) => doc.text(safe(l), { width: this.width - logoW, align: 'right' }));

    const panel = Math.round(pageH * (report.orientation === 'landscape' ? 0.5 : 0.6));
    doc.y = Math.max(doc.y + 40, panel * 0.38);
    doc.x = this.left;
    doc.rect(this.left, doc.y, 44, 4).fill(GOLD);
    doc.moveDown(1.2);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(GOLD).text(COVER_EYEBROW, this.left, doc.y, { characterSpacing: 2 });
    doc.moveDown(0.5);
    doc.font('Helvetica-Bold').fontSize(30).fillColor(INK).text(safe(report.title.toUpperCase()), { width: this.width, lineGap: 2, characterSpacing: 0.4 });
    if (report.subtitle) doc.moveDown(0.3).font('Helvetica').fontSize(14).fillColor(brand.accent).text(safe(report.subtitle), { width: this.width });

    // Document control on a full-bleed panel in the brand colour
    doc.rect(0, panel, pageW, pageH - panel).fill(brand.accent);
    doc.rect(0, panel, pageW, 4).fill(GOLD);
    let y = panel + 40;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GOLD).text('DOCUMENT CONTROL', this.left, y, { characterSpacing: 1.6 });
    y += 24;
    const labelW = 120;
    (report.meta ?? []).forEach((m) => {
      const value = safe(m.value);
      const h = doc.font('Helvetica').fontSize(11).heightOfString(value, { width: this.width - labelW });
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(ON_ACCENT_MUTED).text(safe(m.label).toUpperCase(), this.left, y + 2, { width: labelW, characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(11).fillColor('#ffffff').text(value, this.left + labelW, y, { width: this.width - labelW });
      y += h + 9;
      doc.moveTo(this.left, y - 4).lineTo(this.left + this.width, y - 4).lineWidth(0.4).strokeColor(ON_ACCENT_LINE).stroke();
      y += 4;
    });
    if (report.notice) doc.font('Helvetica-Oblique').fontSize(9).fillColor(ON_ACCENT_MUTED).text(safe(report.notice), this.left, y + 8, { width: this.width, align: 'justify', lineGap: 1.5 });
    const foot = [brand.organisation, brand.site].filter(Boolean).map(safe).join('  ·  ');
    // Writing low on the page must not trigger pdfkit's automatic page break
    const margins = doc.page.margins;
    doc.page.margins = { ...margins, bottom: 0 };
    doc.font('Helvetica').fontSize(8).fillColor(ON_ACCENT_MUTED).text(foot, this.left, pageH - 44, { width: this.width, lineBreak: false });
    doc.page.margins = margins;
    this.newPage();
  }

  heading(number: string, title: string, level: number, next = 60) {
    const { doc } = this;
    this.room((level === 0 ? 40 : 26) + next);
    if (level === 0) doc.moveDown(0.6);
    doc.x = this.left;
    const size = level === 0 ? 14 : level === 1 ? 11.5 : 10.5;
    const color = level === 0 ? this.brand.accent : INK;
    doc.font('Helvetica-Bold').fontSize(size).fillColor(color).text(`${number}  ${safe(level === 0 ? title.toUpperCase() : title)}`, { characterSpacing: level === 0 ? 0.4 : 0 });
    if (level === 0) {
      doc.moveTo(this.left, doc.y + 2).lineTo(this.left + this.width, doc.y + 2).lineWidth(0.6).strokeColor(LINE).stroke();
      doc.moveDown(0.6);
    } else doc.moveDown(0.35);
  }

  paragraph(text: string) {
    this.room(30);
    this.doc.x = this.left;
    this.rich(text, BODY_SIZE, this.width);
    this.doc.moveDown(0.7);
  }

  bullets(items: string[], numbered?: boolean) {
    items.forEach((item, i) => {
      this.room(24);
      const y = this.doc.y;
      this.doc.font('Helvetica-Bold').fontSize(BODY_SIZE).fillColor(this.brand.accent).text(numbered ? `${i + 1}.` : '•', this.left + 4, y, { width: 16 });
      this.doc.y = y;
      this.doc.x = this.left + 20;
      this.rich(item, BODY_SIZE, this.width - 20);
      this.doc.moveDown(0.35);
    });
    this.doc.x = this.left;
    this.doc.moveDown(0.4);
  }

  kpis(items: Kpi[]) {
    const { doc } = this;
    const perRow = Math.min(4, items.length);
    const gap = 8;
    const w = (this.width - gap * (perRow - 1)) / perRow;
    const h = 58;
    for (let i = 0; i < items.length; i += perRow) {
      this.room(h + 10);
      const y = doc.y;
      items.slice(i, i + perRow).forEach((k, j) => {
        const x = this.left + j * (w + gap);
        doc.roundedRect(x, y, w, h, 6).fill('#f8fafc');
        doc.rect(x, y + 8, 3, h - 16).fill(toneBar(k.tone, this.brand.accent));
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(MUTED).text(safe(k.label).toUpperCase(), x + 12, y + 9, { width: w - 18, lineBreak: false, ellipsis: true });
        const value = safe(k.value);
        let size = 16;
        while (size > 9 && doc.font('Helvetica-Bold').fontSize(size).widthOfString(value) > w - 18) size -= 1;
        doc.font('Helvetica-Bold').fontSize(size).fillColor(INK).text(value, x + 12, y + 21 + (16 - size) / 2, { width: w - 18, height: 18, lineBreak: false, ellipsis: true });
        if (k.note) doc.font('Helvetica').fontSize(7.5).fillColor(k.tone && k.tone !== 'neutral' ? TONES[k.tone].text : MUTED).text(safe(k.note), x + 12, y + 41, { width: w - 18, lineBreak: false, ellipsis: true });
      });
      doc.y = y + h + gap;
    }
    doc.x = this.left;
    doc.moveDown(0.5);
  }

  table({ columns, rows, total, source, colors }: TableBlock) {
    const { doc } = this;
    const widths = columnShares(columns).map((f) => f * this.width);
    const pad = 5;
    const size = columns.length > 7 ? 8 : 8.8;
    const rowHeight = (cells: string[], bold: boolean) =>
      Math.max(...cells.map((t, c) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).heightOfString(flat(t), { width: widths[c]! - pad * 2 }))) + pad * 2;
    const draw = (cells: string[], y: number, h: number, kind: 'head' | 'row' | 'total', r = 0) => {
      let x = this.left;
      if (kind === 'head') doc.rect(this.left, y, this.width, h).fill(this.brand.accent);
      else if (kind === 'row' && r % 2 === 1) doc.rect(this.left, y, this.width, h).fill(ZEBRA);
      cells.forEach((t, c) => {
        const col = columns[c]!;
        const color = kind === 'head' ? '#ffffff' : (colors?.(r, c) ?? BODY);
        doc
          .font(kind === 'row' ? (colors?.(r, c) ? 'Helvetica-Bold' : 'Helvetica') : 'Helvetica-Bold')
          .fontSize(kind === 'head' ? size - 0.3 : size)
          .fillColor(color)
          .text(flat(t), x + pad, y + pad, { width: widths[c]! - pad * 2, align: col.align ?? 'left' });
        x += widths[c]!;
      });
      doc.moveTo(this.left, y + h).lineTo(this.left + this.width, y + h).lineWidth(kind === 'total' ? 1 : 0.5).strokeColor(kind === 'total' ? '#94a3b8' : LINE).stroke();
    };
    const header = columns.map((c) => c.header);
    const headH = rowHeight(header, true);
    this.room(headH + 24);
    let y = doc.y;
    draw(header, y, headH, 'head');
    y += headH;
    rows.forEach((row, r) => {
      const h = rowHeight(row, false);
      // A row never splits; the header repeats on the new page
      if (y + h > this.bottom) {
        y = this.newPage();
        draw(header, y, headH, 'head');
        y += headH;
      }
      draw(row, y, h, 'row', r);
      y += h;
    });
    if (total) {
      const h = rowHeight(total, true);
      if (y + h > this.bottom) y = this.newPage();
      draw(total, y, h, 'total');
      y += h;
    }
    doc.y = y + 4;
    doc.x = this.left;
    this.source(source);
  }

  chart(block: Extract<Block, { kind: 'chart' }>) {
    const { doc } = this;
    const width = Math.min(this.width, 520);
    const height = chartHeight(block.chart);
    this.room(height + 26);
    const y = doc.y;
    SVGtoPDF(doc, chartSvg(safeChart(block.chart), this.brand.accent, width, height), this.left, y, {
      width,
      height,
      assumePt: true,
    });
    doc.y = y + height + 4;
    doc.x = this.left;
    this.source(block.source);
  }

  callout(tone: Tone, title: string | undefined, text: string) {
    const { doc } = this;
    const t = TONES[tone];
    const inner = this.width - 24;
    const body = this.lines(text, 9.5, inner);
    const h = (title ? doc.font('Helvetica-Bold').fontSize(9.5).heightOfString(safe(title), { width: inner }) + 3 : 0) + body.lines.length * body.lineHeight + 18;
    this.room(h + 8);
    const y = doc.y;
    doc.rect(this.left, y, this.width, h).fill(t.fill);
    doc.rect(this.left, y, 3, h).fill(t.bar);
    doc.x = this.left + 14;
    doc.y = y + 9;
    if (title) doc.font('Helvetica-Bold').fontSize(9.5).fillColor(t.text).text(safe(title), { width: inner }).moveDown(0.15);
    this.rich(text, 9.5, inner, t.text);
    doc.y = y + h + 8;
    doc.x = this.left;
    doc.moveDown(0.3);
  }

  block(b: Block) {
    if (b.kind === 'paragraph') this.paragraph(b.text);
    else if (b.kind === 'bullets') this.bullets(b.items, b.numbered);
    else if (b.kind === 'kpis') this.kpis(b.items);
    else if (b.kind === 'table') this.table(b);
    else if (b.kind === 'chart') this.chart(b);
    else if (b.kind === 'actions') this.table(actionTable(b.rows));
    else this.callout(b.tone, b.title, b.text);
  }

  /** Roughly how much of the first block must fit under a heading so the heading is not left alone */
  lead(s: Section): number {
    const b = s.blocks[0];
    if (!b) return s.sections?.[0] ? 30 + this.lead(s.sections[0]) : 0;
    if (b.kind === 'chart') return chartHeight(b.chart) + 26;
    if (b.kind === 'kpis') return 70;
    if (b.kind === 'table' || b.kind === 'actions') return 80;
    return 40;
  }

  section(s: Section, number: number[]) {
    const label = number.length === 1 ? `${number[0]}.0` : number.join('.');
    this.heading(label, s.title, number.length - 1, this.lead(s));
    s.blocks.forEach((b) => this.block(b));
    s.sections?.forEach((child, i) => this.section(child, [...number, i + 1]));
  }

  /** Running header and footer on every page after the cover, numbered from the first content page */
  frame() {
    const { doc, brand, report } = this;
    const range = doc.bufferedPageRange();
    for (let i = range.start + 1; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      // Writing in the margins must not trigger pdfkit's automatic page breaks
      const margins = doc.page.margins;
      doc.page.margins = { top: 0, bottom: 0, left: margins.left, right: margins.right };
      this.logo(this.left, 22, [60, 26]);
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(`${safe(brand.organisation)}  ·  ${safe(report.title)}`, this.left, 30, { width: this.width, align: 'right', lineBreak: false });
      doc.moveTo(this.left, 52).lineTo(this.left + this.width, 52).lineWidth(0.6).strokeColor(LINE).stroke();
      const fy = doc.page.height - 42;
      doc.moveTo(this.left, fy - 6).lineTo(this.left + this.width, fy - 6).lineWidth(0.6).strokeColor(LINE).stroke();
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(safe(brand.footer), this.left, fy, { width: this.width - 70, lineBreak: true, height: 22, ellipsis: true });
      doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text(`Page ${i - range.start} of ${range.count - 1}`, this.left + this.width - 70, fy, { width: 70, align: 'right', lineBreak: false });
      doc.page.margins = margins;
    }
  }

  render() {
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      this.doc.on('data', (c: Buffer) => chunks.push(c));
      this.doc.on('end', () => resolve(Buffer.concat(chunks)));
      this.doc.on('error', reject);
      try {
        this.cover();
        this.report.sections.forEach((s, i) => this.section(s, [i + 1]));
        this.frame();
        this.doc.end();
      } catch (err) {
        reject(err);
      }
    });
  }
}

/** The report as a branded A4 PDF */
export const renderPdf = (report: ReportDoc, brand: Brand) => new Writer(prepare(report), brand).render();
