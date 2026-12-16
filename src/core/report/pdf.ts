import { chartHeight, chartSvg } from './chart';
import { BODY, INK, LINE, MUTED, TONES, ZEBRA, actionTable, boldRuns, columnShares, plain, prepare, toneBar, type TableBlock } from './theme';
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
    .replace(/[^\x00-\xff•]/g, '');

const flat = (text: string) => plain(safe(text));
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

  rich(text: string, size: number, opts: Record<string, unknown> = {}, color = BODY) {
    const parts = boldRuns(safe(text));
    this.doc.fontSize(size).fillColor(color);
    parts.forEach((p, i) =>
      this.doc.font(p.bold ? 'Helvetica-Bold' : 'Helvetica').text(p.text, { lineGap: 2.2, ...opts, continued: i < parts.length - 1 }),
    );
  }

  cover() {
    const { doc, brand, report } = this;
    const top = 36;
    const logoW = this.logo(this.left, top, [120, 52]) ? 132 : 0;
    const right = this.left + this.width;
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(safe(brand.organisation), this.left + logoW, top + 2, { width: this.width - logoW, align: 'right' });
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
    [brand.site, ...brand.address].filter(Boolean).forEach((l) => doc.text(safe(l), { width: this.width - logoW, align: 'right' }));
    const ruleY = Math.max(doc.y, top + 56) + 10;
    doc.rect(this.left, ruleY, this.width, 2.5).fill(brand.accent);
    doc.rect(this.left, ruleY + 2.5, this.width * 0.22, 2.5).fill('#d4a017');

    doc.y = ruleY + 24;
    doc.x = this.left;
    doc.font('Helvetica-Bold').fontSize(22).fillColor(INK).text(safe(report.title.toUpperCase()), { characterSpacing: 0.3 });
    if (report.subtitle) doc.moveDown(0.15).font('Helvetica').fontSize(12).fillColor(brand.accent).text(safe(report.subtitle));
    if (report.meta?.length) {
      doc.moveDown(0.6);
      const col = this.width / 2;
      const y0 = doc.y;
      report.meta.forEach((m, i) => {
        const x = this.left + (i % 2) * col;
        const y = y0 + Math.floor(i / 2) * 15;
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(MUTED).text(`${safe(m.label).toUpperCase()}`, x, y, { width: 92, lineBreak: false });
        doc.font('Helvetica').fontSize(9).fillColor(BODY).text(safe(m.value), x + 94, y - 0.5, { width: col - 100, lineBreak: false, ellipsis: true });
      });
      doc.y = y0 + Math.ceil(report.meta.length / 2) * 15;
      doc.x = this.left;
    }
    if (report.notice) doc.moveDown(0.5).font('Helvetica-Oblique').fontSize(8.5).fillColor(MUTED).text(safe(report.notice), this.left, doc.y, { width: this.width });
    doc.moveDown(0.4);
    doc.moveTo(this.left, doc.y).lineTo(right, doc.y).lineWidth(0.6).strokeColor(LINE).stroke();
    doc.moveDown(0.8);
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
    this.rich(text, 10, { width: this.width });
    this.doc.moveDown(0.6);
  }

  bullets(items: string[], numbered?: boolean) {
    items.forEach((item, i) => {
      this.room(24);
      const y = this.doc.y;
      this.doc.font('Helvetica-Bold').fontSize(10).fillColor(this.brand.accent).text(numbered ? `${i + 1}.` : '•', this.left + 4, y, { width: 16 });
      this.doc.y = y;
      this.doc.x = this.left + 20;
      this.rich(item, 10, { width: this.width - 20 });
      this.doc.moveDown(0.25);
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
    const h = (title ? doc.font('Helvetica-Bold').fontSize(9.5).heightOfString(safe(title), { width: inner }) + 3 : 0) + doc.font('Helvetica').fontSize(9.5).heightOfString(flat(text), { width: inner, lineGap: 2.2 }) + 18;
    this.room(h + 8);
    const y = doc.y;
    doc.rect(this.left, y, this.width, h).fill(t.fill);
    doc.rect(this.left, y, 3, h).fill(t.bar);
    doc.x = this.left + 14;
    doc.y = y + 9;
    if (title) doc.font('Helvetica-Bold').fontSize(9.5).fillColor(t.text).text(safe(title), { width: inner }).moveDown(0.15);
    this.rich(text, 9.5, { width: inner }, t.text);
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

  /** Running header from page 2, and a footer with the disclaimer and page numbers on every page */
  frame() {
    const { doc, brand, report } = this;
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      // Writing in the margins must not trigger pdfkit's automatic page breaks
      const margins = doc.page.margins;
      doc.page.margins = { top: 0, bottom: 0, left: margins.left, right: margins.right };
      if (i > range.start) {
        this.logo(this.left, 22, [60, 26]);
        doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(`${safe(brand.organisation)}  ·  ${safe(report.title)}`, this.left, 30, { width: this.width, align: 'right', lineBreak: false });
        doc.moveTo(this.left, 52).lineTo(this.left + this.width, 52).lineWidth(0.6).strokeColor(LINE).stroke();
      }
      const fy = doc.page.height - 42;
      doc.moveTo(this.left, fy - 6).lineTo(this.left + this.width, fy - 6).lineWidth(0.6).strokeColor(LINE).stroke();
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(safe(brand.footer), this.left, fy, { width: this.width - 70, lineBreak: true, height: 22, ellipsis: true });
      doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text(`Page ${i - range.start + 1} of ${range.count}`, this.left + this.width - 70, fy, { width: 70, align: 'right', lineBreak: false });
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
