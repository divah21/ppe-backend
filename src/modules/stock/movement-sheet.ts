import { DATE_FMT, MONEY_FMT, type Sheet } from '../reports/xlsx';
import type { StockMovement } from './movements';

export const movementSheet = (rows: StockMovement[], total: number): Sheet => ({
  name: 'Stock movements',
  title: 'Stock movements',
  infoLines: [rows.length < total ? `First ${rows.length} of ${total} movements; narrow the filters for the rest` : `${total} movements`],
  columns: [
    { header: 'Date', key: 'at', width: 12, numFmt: DATE_FMT },
    { header: 'Type', key: 'type', width: 11 },
    { header: 'Item', key: 'item', width: 32 },
    { header: 'Code', key: 'code', width: 14 },
    { header: 'Size', key: 'size', width: 8 },
    { header: 'Store', key: 'location', width: 16 },
    { header: 'Change', key: 'change', width: 9, align: 'right' },
    { header: 'Balance', key: 'balance', width: 9, align: 'right' },
    { header: 'Unit cost', key: 'unitCost', width: 11, align: 'right', numFmt: MONEY_FMT },
    { header: 'Issued to', key: 'person', width: 28 },
    { header: 'By', key: 'by', width: 16 },
    { header: 'Reason', key: 'note', width: 36 },
  ],
  rows: rows.map((m) => ({
    at: new Date(m.at),
    type: m.type,
    item: m.item?.name ?? null,
    code: m.item?.itemCode ?? null,
    size: m.size,
    location: m.location,
    change: m.change,
    balance: m.balance,
    unitCost: m.unitCost,
    person: m.person,
    by: m.by,
    note: m.note,
  })),
  totalLabel: `Total movements: ${rows.length}`,
});
