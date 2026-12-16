import { renderAsync } from '@resvg/resvg-js';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  ImageRun,
  PageNumber,
  PageOrientation,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TabStopType,
  TextRun,
  VerticalAlign,
  WidthType,
} from 'docx';
import { imageSize } from './brand';
import { chartHeight, chartSvg } from './chart';
import { BODY as BODY_HEX, COVER_EYEBROW, GOLD as GOLD_HEX, INK as INK_HEX, LINE as LINE_HEX, MUTED as MUTED_HEX, ON_ACCENT_MUTED as ON_ACCENT_MUTED_HEX, TONES, ZEBRA, actionTable, boldRuns, columnShares, plain, prepare, toneBar, type TableBlock } from './theme';
import type { Block, Brand, Kpi, ReportDoc, Section } from './types';

const FONT = 'Arial';
const hex = (c: string) => c.replace('#', '').toUpperCase();
const INK = hex(INK_HEX);
const BODY = hex(BODY_HEX);
const MUTED = hex(MUTED_HEX);
const LINE = hex(LINE_HEX);
const GOLD = hex(GOLD_HEX);
const ON_ACCENT_MUTED = hex(ON_ACCENT_MUTED_HEX);
// Body text, in half-points
const BODY_SIZE = 21;

const fit = (data: Buffer, maxW: number, maxH: number) => {
  const { width, height } = imageSize(data) ?? { width: 200, height: 100 };
  const k = Math.min(maxW / width, maxH / height);
  return { width: Math.round(width * k), height: Math.round(height * k) };
};

const runs = (text: string, o: { size?: number; color?: string } = {}) =>
  boldRuns(text).map((p) => new TextRun({ text: p.text, bold: p.bold, font: FONT, size: o.size ?? BODY_SIZE, color: o.color ?? BODY }));

const logoRun = (brand: Brand, maxW: number, maxH: number) =>
  brand.logo ? new ImageRun({ type: brand.logo.type === 'image/png' ? 'png' : 'jpg', data: brand.logo.data, transformation: fit(brand.logo.data, maxW, maxH) }) : null;

const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const noBorders = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };

// Pages are A4 with 1134-twip side margins
const PAGE = { width: 11906, height: 16838 };
const SIDE = 1134;

class Builder {
  out: Array<Paragraph | Table> = [];
  // Twentieths of a point across the text area
  width: number;

  constructor(
    readonly report: ReportDoc,
    readonly brand: Brand,
    /** Each chart's picture for readers that cannot show SVG, drawn before the build */
    readonly fallbacks: Map<Block, Buffer>,
  ) {
    this.width = (report.orientation === 'landscape' ? PAGE.height : PAGE.width) - SIDE * 2;
  }

  get accent() {
    return hex(this.brand.accent);
  }

  /** The cover page, a section of its own with no header or footer */
  cover(): Array<Paragraph | Table> {
    const { brand, report } = this;
    const lines = [brand.site, ...brand.address].filter(Boolean);
    const logo = logoRun(brand, 230, 100);
    const cell = (children: Paragraph[], w: number) => new TableCell({ width: { size: w, type: WidthType.DXA }, verticalAlign: VerticalAlign.CENTER, children });
    const masthead = new Table({
      width: { size: this.width, type: WidthType.DXA },
      borders: noBorders,
      rows: [
        new TableRow({
          children: [
            cell([new Paragraph({ children: logo ? [logo] : [] })], this.width / 2),
            cell(
              [
                new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: brand.organisation, bold: true, font: FONT, size: 22, color: INK })] }),
                ...lines.map((l) => new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: l, font: FONT, size: 18, color: MUTED })] })),
              ],
              this.width / 2,
            ),
          ],
        }),
      ],
    });
    const onAccent = (text: string, o: { size: number; bold?: boolean; italics?: boolean; color?: string }) =>
      new TextRun({ text, font: FONT, size: o.size, bold: o.bold, italics: o.italics, color: o.color ?? 'FFFFFF' });
    const fill = { type: ShadingType.CLEAR, color: 'auto', fill: this.accent };
    const label = 2300;
    const gap = report.orientation === 'landscape' ? 0.3 : 1;
    const control = new Table({
      width: { size: this.width, type: WidthType.DXA },
      borders: { ...noBorders, top: { style: BorderStyle.SINGLE, size: 36, color: GOLD } },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              columnSpan: 2,
              shading: fill,
              margins: { top: 360, bottom: 120, left: 360, right: 360 },
              children: [new Paragraph({ children: [onAccent('DOCUMENT CONTROL', { size: 17, bold: true, color: GOLD })] })],
            }),
          ],
        }),
        ...(report.meta ?? []).map(
          (m) =>
            new TableRow({
              children: [
                new TableCell({ width: { size: label, type: WidthType.DXA }, shading: fill, margins: { top: 90, bottom: 90, left: 360 }, children: [new Paragraph({ children: [onAccent(m.label.toUpperCase(), { size: 16, bold: true, color: ON_ACCENT_MUTED })] })] }),
                new TableCell({ width: { size: this.width - label, type: WidthType.DXA }, shading: fill, margins: { top: 90, bottom: 90, right: 360 }, children: [new Paragraph({ children: [onAccent(m.value, { size: 22 })] })] }),
              ],
            }),
        ),
        new TableRow({
          children: [
            new TableCell({
              columnSpan: 2,
              shading: fill,
              margins: { top: 200, bottom: 360, left: 360, right: 360 },
              children: report.notice ? [new Paragraph({ alignment: AlignmentType.BOTH, children: [onAccent(report.notice, { size: 17, italics: true, color: ON_ACCENT_MUTED })] })] : [new Paragraph({})],
            }),
          ],
        }),
      ],
    });
    return [
      masthead,
      new Paragraph({ spacing: { before: 2600 * gap }, border: { top: { style: BorderStyle.SINGLE, size: 24, color: GOLD, space: 12 } }, indent: { right: this.width - 900 }, children: [] }),
      new Paragraph({ spacing: { after: 120 }, children: [new TextRun({ text: COVER_EYEBROW, bold: true, font: FONT, size: 18, color: GOLD, characterSpacing: 40 })] }),
      new Paragraph({ spacing: { after: 160 }, children: [new TextRun({ text: report.title.toUpperCase(), bold: true, font: FONT, size: 60, color: INK })] }),
      ...(report.subtitle ? [new Paragraph({ children: [new TextRun({ text: report.subtitle, font: FONT, size: 28, color: this.accent })] })] : []),
      new Paragraph({ spacing: { before: 2000 * gap } }),
      control,
    ];
  }

  heading(number: string, title: string, level: number) {
    const size = level === 0 ? 28 : level === 1 ? 23 : 21;
    this.out.push(
      new Paragraph({
        keepNext: true,
        spacing: { before: level === 0 ? 360 : 220, after: 120 },
        border: level === 0 ? { bottom: { style: BorderStyle.SINGLE, size: 4, color: LINE, space: 4 } } : undefined,
        children: [new TextRun({ text: `${number}  ${level === 0 ? title.toUpperCase() : title}`, bold: true, font: FONT, size, color: level === 0 ? this.accent : INK })],
      }),
    );
  }

  table({ columns, rows, total, source, colors }: TableBlock) {
    const widths = columnShares(columns).map((f) => Math.round(f * this.width));
    const size = columns.length > 7 ? 16 : 17;
    const align = (c: number) => (columns[c]!.align === 'right' ? AlignmentType.RIGHT : columns[c]!.align === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT);
    const cell = (text: string, c: number, o: { fill?: string; bold?: boolean; color?: string }) =>
      new TableCell({
        width: { size: widths[c]!, type: WidthType.DXA },
        shading: o.fill ? { type: ShadingType.CLEAR, color: 'auto', fill: o.fill } : undefined,
        margins: { top: 60, bottom: 60, left: 90, right: 90 },
        children: [new Paragraph({ alignment: align(c), children: [new TextRun({ text: plain(text), bold: o.bold, font: FONT, size, color: o.color ?? BODY })] })],
      });
    const border = { style: BorderStyle.SINGLE, size: 4, color: LINE };
    this.out.push(
      new Table({
        width: { size: this.width, type: WidthType.DXA },
        layout: TableLayoutType.FIXED,
        borders: { top: border, bottom: border, left: none, right: none, insideHorizontal: border, insideVertical: none },
        rows: [
          new TableRow({ tableHeader: true, children: columns.map((col, c) => cell(col.header, c, { fill: this.accent, bold: true, color: 'FFFFFF' })) }),
          ...rows.map(
            (row, r) =>
              new TableRow({
                cantSplit: true,
                children: row.map((t, c) => {
                  const color = colors?.(r, c);
                  return cell(t, c, { fill: r % 2 ? hex(ZEBRA) : undefined, color: color && hex(color), bold: !!color });
                }),
              }),
          ),
          ...(total ? [new TableRow({ children: total.map((t, c) => cell(t, c, { bold: true, fill: 'F1F5F9' })) })] : []),
        ],
      }),
    );
    this.source(source);
  }

  source(source?: string) {
    this.out.push(
      new Paragraph({ spacing: { before: 60, after: 200 }, children: source ? [new TextRun({ text: `Source: ${source}`, italics: true, font: FONT, size: 15, color: MUTED })] : [] }),
    );
  }

  kpis(items: Kpi[]) {
    const per = Math.min(4, items.length);
    const w = Math.round(this.width / per);
    const rows: TableRow[] = [];
    for (let i = 0; i < items.length; i += per) {
      rows.push(
        new TableRow({
          children: items.slice(i, i + per).map(
            (k) =>
              new TableCell({
                width: { size: w, type: WidthType.DXA },
                shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
                margins: { top: 100, bottom: 100, left: 140, right: 100 },
                borders: { top: none, bottom: none, right: { style: BorderStyle.SINGLE, size: 24, color: 'FFFFFF' }, left: { style: BorderStyle.SINGLE, size: 18, color: hex(toneBar(k.tone, this.brand.accent)) } },
                children: [
                  new Paragraph({ children: [new TextRun({ text: k.label.toUpperCase(), bold: true, font: FONT, size: 14, color: MUTED })] }),
                  new Paragraph({ children: [new TextRun({ text: k.value, bold: true, font: FONT, size: 30, color: INK })] }),
                  ...(k.note ? [new Paragraph({ children: [new TextRun({ text: k.note, font: FONT, size: 14, color: k.tone && k.tone !== 'neutral' ? hex(TONES[k.tone].bar) : MUTED })] })] : []),
                ],
              }),
          ),
        }),
      );
    }
    this.out.push(new Table({ width: { size: this.width, type: WidthType.DXA }, borders: noBorders, rows }), new Paragraph({ spacing: { after: 160 } }));
  }

  chart(b: Extract<Block, { kind: 'chart' }>) {
    const width = 500;
    const height = chartHeight(b.chart);
    const shown = Math.min(width, this.width / 20) * (96 / 72);
    const transformation = { width: Math.round(shown), height: Math.round((shown * height) / width) };
    // Word draws the SVG with its own fonts, so labels show even where the server has none
    const svg = Buffer.from(chartSvg(b.chart, this.brand.accent, width, height));
    this.out.push(
      new Paragraph({ keepNext: true, children: [new ImageRun({ type: 'svg', data: svg, fallback: { type: 'png', data: this.fallbacks.get(b)! }, transformation })] }),
    );
    this.source(b.source);
  }

  block(b: Block) {
    if (b.kind === 'paragraph') this.out.push(new Paragraph({ alignment: AlignmentType.BOTH, spacing: { after: 160, line: 288 }, children: runs(b.text) }));
    else if (b.kind === 'bullets')
      b.items.forEach((item, i) =>
        this.out.push(
          new Paragraph({
            alignment: AlignmentType.BOTH,
            spacing: { after: 100, line: 276 },
            indent: { left: 360, hanging: 260 },
            tabStops: [{ type: TabStopType.LEFT, position: 360 }],
            children: [new TextRun({ text: b.numbered ? `${i + 1}.\t` : '•\t', bold: true, font: FONT, size: BODY_SIZE, color: this.accent }), ...runs(item)],
          }),
        ),
      );
    else if (b.kind === 'kpis') this.kpis(b.items);
    else if (b.kind === 'table') this.table(b);
    else if (b.kind === 'chart') this.chart(b);
    else if (b.kind === 'actions') this.table(actionTable(b.rows));
    else
      this.out.push(
        new Table({
          width: { size: this.width, type: WidthType.DXA },
          borders: { ...noBorders, left: { style: BorderStyle.SINGLE, size: 24, color: hex(TONES[b.tone].bar) } },
          rows: [
            new TableRow({
              children: [
                new TableCell({
                  shading: { type: ShadingType.CLEAR, color: 'auto', fill: hex(TONES[b.tone].fill) },
                  margins: { top: 100, bottom: 100, left: 160, right: 160 },
                  children: [
                    ...(b.title ? [new Paragraph({ children: [new TextRun({ text: b.title, bold: true, font: FONT, size: 19, color: INK })] })] : []),
                    new Paragraph({ alignment: AlignmentType.BOTH, children: runs(b.text, { size: 19 }) }),
                  ],
                }),
              ],
            }),
          ],
        }),
        new Paragraph({ spacing: { after: 160 } }),
      );
  }

  section(s: Section, number: number[]) {
    this.heading(number.length === 1 ? `${number[0]}.0` : number.join('.'), s.title, number.length - 1);
    s.blocks.forEach((b) => this.block(b));
    s.sections?.forEach((child, i) => this.section(child, [...number, i + 1]));
  }

  build() {
    const { brand, report } = this;
    const cover = this.cover();
    report.sections.forEach((s, i) => this.section(s, [i + 1]));
    const small = logoRun(brand, 70, 30);
    const landscape = report.orientation === 'landscape';
    const page = {
      size: { ...PAGE, orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
      margin: { top: 1300, bottom: 1200, left: SIDE, right: SIDE, header: 500, footer: 500 },
    };
    const footer = new Footer({
        children: [
          new Paragraph({
            tabStops: [{ type: TabStopType.RIGHT, position: this.width }],
            border: { top: { style: BorderStyle.SINGLE, size: 4, color: LINE, space: 4 } },
            children: [
              new TextRun({ text: brand.footer, font: FONT, size: 14, color: MUTED }),
              new TextRun({ children: ['\tPage ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES_IN_SECTION], bold: true, font: FONT, size: 16, color: MUTED }),
            ],
          }),
        ],
      });
    return Packer.toBuffer(
      new Document({
        creator: `${brand.organisation} PPE System`,
        title: report.title,
        styles: { default: { document: { run: { font: FONT, size: 20 } } } },
        sections: [
          { properties: { page: { ...page, margin: { ...page.margin, top: 1000 } } }, children: cover },
          {
            properties: { page: { ...page, pageNumbers: { start: 1 } } },
            headers: {
              default: new Header({
                children: [
                  new Paragraph({
                    tabStops: [{ type: TabStopType.RIGHT, position: this.width }],
                    border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: LINE, space: 4 } },
                    children: [...(small ? [small] : []), new TextRun({ text: `\t${brand.organisation}  ·  ${report.title}`, font: FONT, size: 16, color: MUTED })],
                  }),
                ],
              }),
            },
            footers: { default: footer },
            children: this.out,
          },
        ],
      }),
    );
  }
}

/** The report as a branded Word document */
export const renderDocx = async (report: ReportDoc, brand: Brand) => {
  const doc = prepare(report);
  const charts: Extract<Block, { kind: 'chart' }>[] = [];
  const collect = (s: Section) => {
    s.blocks.forEach((b) => b.kind === 'chart' && charts.push(b));
    s.sections?.forEach(collect);
  };
  doc.sections.forEach(collect);
  // Rasterised off the main thread; drawn at twice the size so it stays sharp in print
  const pngs = await Promise.all(
    charts.map((b) => renderAsync(chartSvg(b.chart, brand.accent, 500, chartHeight(b.chart)), { fitTo: { mode: 'zoom', value: 2 }, background: '#ffffff', font: { defaultFontFamily: 'Arial' } })),
  );
  return new Builder(doc, brand, new Map(charts.map((b, i) => [b, pngs[i]!.asPng()]))).build();
};
