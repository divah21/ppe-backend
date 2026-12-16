/** "2026-11-01" -> "1 Nov 2026" */
export const longDate = (iso: string | Date) =>
  new Date(typeof iso === 'string' ? `${iso.slice(0, 10)}T12:00:00Z` : iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** 1234.5 and "USD" -> "USD 1,234.50" */
export const formatMoney = (n: number, currency: string) => `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const formatCount = (n: number) => n.toLocaleString('en-US');
export const formatPct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '0%');
