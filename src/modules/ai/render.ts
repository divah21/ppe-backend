import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from 'docx';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit');

/*
 * Reports come back from the model as plain markdown. Only the parts a report needs are drawn:
 * headings, paragraphs, bullet and numbered lists, tables and bold text. The web's Markdown view
 * (features/ai/markdown.tsx) reads the same subset; change both together.
 */

type Block =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullet'; text: string; number?: number }
  | { kind: 'table'; rows: string[][] };

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

const parseMarkdown = (md: string): Block[] => {
  const blocks: Block[] = [];
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: 'paragraph', text: para.join(' ') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (!line.trim()) flush();
    else if (heading) {
      flush();
      blocks.push({ kind: 'heading', level: heading[1]!.length as 1 | 2 | 3, text: heading[2]! });
    } else if (bullet) {
      flush();
      blocks.push({ kind: 'bullet', text: bullet[1]! });
    } else if (numbered) {
      flush();
      blocks.push({ kind: 'bullet', text: numbered[2]!, number: Number(numbered[1]) });
    } else if (line.trim().startsWith('|')) {
      flush();
      const rows: string[][] = [];
      for (; i < lines.length && (lines[i] ?? '').trim().startsWith('|'); i++) {
        // Skip the |---|---| rule under the header
        if (!/^\s*\|?\s*:?-{2,}/.test(lines[i]!)) rows.push(cells(lines[i]!));
      }
      i--;
      blocks.push({ kind: 'table', rows });
    } else para.push(line.trim());
  }
  flush();
  return blocks;
};

/** Splits "a **b** c" into plain and bold runs */
const runs = (text: string) =>
  text
    .split(/(\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((part) => (part.startsWith('**') && part.endsWith('**') ? { text: part.slice(2, -2), bold: true } : { text: part, bold: false }));

const plain = (text: string) => text.replace(/\*\*/g, '');
const textRuns = (text: string) => runs(text).map((r) => new TextRun(r));

const HEADINGS = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 } as const;

export const toDocx = async (title: string, subtitle: string, md: string) => {
  const children: Array<Paragraph | Table> = [
    new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
    new Paragraph({ children: [new TextRun({ text: subtitle, italics: true, color: '555555' })] }),
  ];
  for (const b of parseMarkdown(md)) {
    if (b.kind === 'heading') children.push(new Paragraph({ text: plain(b.text), heading: HEADINGS[b.level] }));
    else if (b.kind === 'paragraph') children.push(new Paragraph({ children: textRuns(b.text), spacing: { after: 120 } }));
    else if (b.kind === 'bullet')
      children.push(
        b.number
          ? new Paragraph({ children: [new TextRun(`${b.number}. `), ...textRuns(b.text)], indent: { left: 360 } })
          : new Paragraph({ children: textRuns(b.text), bullet: { level: 0 } }),
      );
    else {
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: b.rows.map(
            (row, r) =>
              new TableRow({
                tableHeader: r === 0,
                children: row.map(
                  (cell) =>
                    new TableCell({
                      children: [new Paragraph({ alignment: AlignmentType.LEFT, children: runs(cell).map((x) => new TextRun({ ...x, bold: x.bold || r === 0 })) })],
                    }),
                ),
              }),
          ),
        }),
        new Paragraph({ text: '' }),
      );
    }
  }
  return Packer.toBuffer(new Document({ creator: 'PPE System', title, sections: [{ children }] }));
};

export const toPdf = (title: string, subtitle: string, md: string) =>
  new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const write = (text: string, size: number, opts: Record<string, unknown> = {}) => {
      const parts = runs(text);
      doc.fontSize(size);
      parts.forEach((p, i) => doc.font(p.bold ? 'Helvetica-Bold' : 'Helvetica').text(p.text, { ...opts, continued: i < parts.length - 1 }));
    };

    doc.font('Helvetica-Bold').fontSize(18).text(title);
    doc.font('Helvetica-Oblique').fontSize(10).fillColor('#555555').text(subtitle).fillColor('black').moveDown();
    for (const b of parseMarkdown(md)) {
      if (b.kind === 'heading') {
        doc.moveDown(0.5).font('Helvetica-Bold').fontSize(b.level === 1 ? 15 : b.level === 2 ? 13 : 11.5).text(plain(b.text));
        doc.moveDown(0.25);
      } else if (b.kind === 'paragraph') {
        write(b.text, 10.5);
        doc.moveDown(0.5);
      } else if (b.kind === 'bullet') {
        write(`${b.number ? `${b.number}.` : '•'} ${b.text}`, 10.5, { indent: 12 });
      } else {
        const columns = Math.max(...b.rows.map((r) => r.length));
        const colWidth = width / columns;
        doc.moveDown(0.3);
        b.rows.forEach((row, r) => {
          const cellsText = row.map(plain);
          doc.font(r === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
          const height = Math.max(...cellsText.map((t) => doc.heightOfString(t, { width: colWidth - 6 })));
          // Rows never split across pages, so their cells stay side by side
          if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage();
          const top = doc.y;
          cellsText.forEach((t, c) => doc.text(t, left + c * colWidth, top, { width: colWidth - 6 }));
          const bottom = top + height;
          doc.moveTo(left, bottom + 2).lineTo(left + width, bottom + 2).strokeColor('#dddddd').stroke();
          doc.y = bottom + 5;
        });
        doc.x = left;
        doc.moveDown(0.5);
      }
    }
    doc.end();
  });
