import type { Sheet } from '../modules/reports/xlsx';

// The v1 PDF table builder (same styling as the v1 reports), typed for v2
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildTablePdf } = require('../../helpers/report_table_helper') as {
  buildTablePdf: (input: {
    columns: Array<{ header: string; key: string; w: number; align?: string }>;
    rows: Array<Record<string, unknown>>;
    meta: { title: string; infoLines: string[]; generatedBy?: string; generatedAt?: Date; totalLabel?: string };
  }) => Promise<Buffer>;
};

const cellText = (v: unknown) => (v instanceof Date ? v.toLocaleDateString('en-GB') : v === null || v === undefined ? '' : String(v));

/** A landscape A4 PDF of one export sheet, columns sized in proportion to their Excel widths. */
export const sheetPdf = (sheet: Sheet, generatedBy: string) => {
  const total = sheet.columns.reduce((n, c) => n + c.width, 0);
  return buildTablePdf({
    columns: sheet.columns.map((c) => ({ header: c.header, key: c.key, w: c.width / total, align: c.align })),
    rows: sheet.rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cellText(v)]))),
    meta: { title: sheet.title, infoLines: sheet.infoLines, generatedBy, generatedAt: new Date(), totalLabel: sheet.totalLabel },
  });
};
