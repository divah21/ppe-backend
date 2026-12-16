const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const at = (s: string) => new Date(`${s}T00:00:00Z`);

/** The same number of days immediately before the period, for "vs previous period" */
export const previousRange = (from: string, to: string) => {
  const days = Math.round((at(to).getTime() - at(from).getTime()) / DAY) + 1;
  return { from: iso(new Date(at(from).getTime() - days * DAY)), to: iso(new Date(at(from).getTime() - DAY)) };
};

/** The period's length in whole months, kept between `min` and `max` */
export const periodMonths = (from: string, to: string, min = 3, max = 36) => {
  const days = (at(to).getTime() - at(from).getTime()) / DAY + 1;
  return Math.min(max, Math.max(min, Math.round(days / 30.44)));
};

/** The first day of the month `n - 1` months before `to`, so a trend shows `n` whole months */
export const monthsBack = (to: string, n: number) => {
  const d = at(to);
  return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (n - 1), 1)));
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11" or "2026-11-01" -> "Nov 26" */
export const monthLabel = (key: string) => {
  const m = /^(\d{4})-(\d{2})/.exec(key);
  return m ? `${MONTHS[+m[2]! - 1]} ${m[1]!.slice(2)}` : key;
};

/** Every month from `from` to `to` as "YYYY-MM", so a trend shows quiet months as zero */
export const monthKeys = (from: string, to: string) => {
  const keys: string[] = [];
  for (const d = at(`${from.slice(0, 7)}-01`); iso(d).slice(0, 7) <= to.slice(0, 7); d.setUTCMonth(d.getUTCMonth() + 1)) keys.push(iso(d).slice(0, 7));
  return keys;
};
