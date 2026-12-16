import type { Chart } from './types';

/*
 * Charts are drawn once, as SVG: the PDF draws the SVG as vectors, Word gets it as a PNG and the
 * web preview shows it as is, so a chart looks the same wherever the report is read.
 */

const FONT = 'Helvetica, Arial, sans-serif';
const INK = '#1e293b';
const MUTED = '#64748b';
const GRID = '#e2e8f0';

/** The brand colour first, then a fixed set that stays readable in print and greyscale */
const palette = (accent: string) => [accent, '#d4a017', '#0e7490', '#94a3b8', '#be123c', '#15803d', '#7c3aed', '#ea580c'];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** 1234.5 -> "1,234.5", 1250000 -> "1.25M" */
const short = (n: number) => {
  const abs = Math.abs(n);
  if (abs >= 1e6) return `${+(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${+(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
};

/** A round top for the value axis and its tick step */
const scale = (max: number) => {
  if (max <= 0) return { top: 1, step: 0.25 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  return { top: Math.ceil(max / step) * step, step };
};

const text = (x: number, y: number, s: string, o: { size?: number; anchor?: string; fill?: string; weight?: number } = {}) =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${FONT}" font-size="${o.size ?? 10}" fill="${o.fill ?? MUTED}"${
    o.anchor ? ` text-anchor="${o.anchor}"` : ''
  }${o.weight ? ` font-weight="${o.weight}"` : ''}>${esc(s)}</text>`;

/** Series swatches wrapped across the width, and the height they take */
const legend = (names: string[], colors: string[], width: number) => {
  let x = 0;
  let row = 0;
  const svg = names
    .map((name, i) => {
      const label = clip(name, 28);
      const w = 18 + label.length * 5.6;
      if (x + w > width) {
        x = 0;
        row += 16;
      }
      const out = `<rect x="${x}" y="${row - 8}" width="10" height="10" rx="2" fill="${colors[i % colors.length]}"/>${text(x + 14, row + 1, label, { size: 9.5, fill: INK })}`;
      x += w + 12;
      return out;
    })
    .join('');
  return { svg, height: names.length ? row + 22 : 0 };
};

const cartesian = (chart: Chart, colors: string[], width: number, height: number) => {
  const stacked = chart.kind === 'stacked';
  const totals = chart.categories.map((_, c) => chart.series.reduce((n, s) => n + Math.max(0, s.values[c] ?? 0), 0));
  const max = stacked ? Math.max(0, ...totals) : Math.max(0, ...chart.series.flatMap((s) => s.values));
  const { top, step } = scale(max);
  const left = 46;
  const bottom = 34;
  const plotW = width - left - 8;
  const plotH = height - bottom - 10;
  const y = (v: number) => 10 + plotH - (v / top) * plotH;
  const n = chart.categories.length || 1;
  const band = plotW / n;
  const out: string[] = [];

  for (let v = 0; v <= top + 1e-9; v += step) {
    out.push(`<line x1="${left}" x2="${left + plotW}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="${GRID}" stroke-width="1"/>`);
    out.push(text(left - 6, y(v) + 3, short(v), { size: 9, anchor: 'end' }));
  }
  const every = Math.ceil(n / Math.max(1, Math.floor(plotW / 54)));
  chart.categories.forEach((c, i) => {
    if (i % every) return;
    out.push(text(left + band * i + band / 2, height - bottom + 14, clip(c, Math.max(6, Math.floor((band * every) / 5.5))), { size: 9, anchor: 'middle' }));
  });

  if (chart.kind === 'line') {
    chart.series.forEach((s, si) => {
      const pts = s.values.map((v, i) => `${(left + band * i + band / 2).toFixed(1)},${y(v).toFixed(1)}`);
      out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${colors[si % colors.length]}" stroke-width="2.25" stroke-linejoin="round"/>`);
      s.values.forEach((v, i) => out.push(`<circle cx="${(left + band * i + band / 2).toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.8" fill="${colors[si % colors.length]}"/>`));
    });
  } else {
    const groups = stacked ? 1 : chart.series.length;
    const barW = Math.min(36, (band * 0.7) / groups);
    chart.categories.forEach((_, i) => {
      let base = 0;
      chart.series.forEach((s, si) => {
        const v = Math.max(0, s.values[i] ?? 0);
        const x = left + band * i + (band - barW * groups) / 2 + (stacked ? 0 : si * barW);
        const y0 = y(base + v);
        const h = y(base) - y0;
        if (h > 0) out.push(`<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${(barW - (groups > 1 ? 2 : 0)).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${colors[si % colors.length]}"/>`);
        if (stacked) base += v;
        else if (groups === 1 && n <= 14 && v > 0) out.push(text(x + barW / 2, y0 - 4, short(v), { size: 8.5, anchor: 'middle', fill: INK }));
      });
      if (stacked && n <= 14 && totals[i]! > 0) out.push(text(left + band * i + band / 2, y(totals[i]!) - 4, short(totals[i]!), { size: 8.5, anchor: 'middle', fill: INK }));
    });
  }
  out.push(`<line x1="${left}" x2="${left + plotW}" y1="${y(0)}" y2="${y(0)}" stroke="#94a3b8" stroke-width="1"/>`);
  return out.join('');
};

/** Sideways bars, for rankings with long names such as items or sections; several series sit side by side */
const horizontal = (chart: Chart, colors: string[], width: number, height: number) => {
  const max = Math.max(0, ...chart.series.flatMap((s) => s.values));
  const { top } = scale(max);
  const label = Math.min(190, width * 0.34);
  const plotW = width - label - 52;
  const row = (height - 4) / Math.max(1, chart.categories.length);
  const n = Math.max(1, chart.series.length);
  const barH = Math.min(18, (row * 0.7) / n);
  return chart.categories
    .map((c, i) => {
      const cy = 2 + row * i + row / 2;
      const bars = chart.series.map((s, j) => {
        const v = Math.max(0, s.values[i] ?? 0);
        const w = (v / top) * plotW;
        const y = cy - (barH * n) / 2 + j * barH;
        return `<rect x="${label}" y="${y.toFixed(1)}" width="${Math.max(1, w).toFixed(1)}" height="${(barH - (n > 1 ? 1 : 0)).toFixed(1)}" rx="2" fill="${colors[j % colors.length]}"/>${text(label + w + 5, y + barH / 2 + 3.2, short(v), { size: n > 1 ? 8 : 9, fill: INK })}`;
      });
      return `${text(label - 8, cy + 3.5, clip(c, Math.floor(label / 5.4)), { size: 9.5, anchor: 'end', fill: INK })}${bars.join('')}`;
    })
    .join('');
};

const donut = (chart: Chart, colors: string[], width: number, height: number) => {
  const values = (chart.series[0]?.values ?? []).map((v) => Math.max(0, v));
  const total = values.reduce((a, b) => a + b, 0);
  const r = Math.min(height / 2 - 6, width / 4);
  const cx = r + 10;
  const cy = height / 2;
  const inner = r * 0.6;
  if (!total) return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${GRID}"/>`;
  let a = -Math.PI / 2;
  const arcs = values.map((v, i) => {
    const sweep = (v / total) * Math.PI * 2;
    if (sweep >= Math.PI * 2 - 1e-6) return `<circle cx="${cx}" cy="${cy}" r="${(r + inner) / 2}" fill="none" stroke="${colors[i % colors.length]}" stroke-width="${r - inner}"/>`;
    const p = (ang: number, rad: number) => `${(cx + rad * Math.cos(ang)).toFixed(2)} ${(cy + rad * Math.sin(ang)).toFixed(2)}`;
    const large = sweep > Math.PI ? 1 : 0;
    const d = `M ${p(a, r)} A ${r} ${r} 0 ${large} 1 ${p(a + sweep, r)} L ${p(a + sweep, inner)} A ${inner} ${inner} 0 ${large} 0 ${p(a, inner)} Z`;
    a += sweep;
    return v ? `<path d="${d}" fill="${colors[i % colors.length]}"/>` : '';
  });
  const keyX = cx + r + 24;
  const key = chart.categories
    .map((c, i) => {
      const y = cy - (chart.categories.length * 18) / 2 + i * 18 + 12;
      const pct = Math.round(((values[i] ?? 0) / total) * 100);
      return `<rect x="${keyX}" y="${y - 9}" width="10" height="10" rx="2" fill="${colors[i % colors.length]}"/>${text(keyX + 16, y, `${clip(c, 30)}  ${short(values[i] ?? 0)} (${pct}%)`, { size: 9.5, fill: INK })}`;
    })
    .join('');
  return `${arcs.join('')}${text(cx, cy + 4, short(total), { size: 13, anchor: 'middle', fill: INK, weight: 700 })}${key}`;
};

// A donut's key has room for eight slices; a bar ranking for a dozen
const MAX_RANKED = { donut: 8, bars: 12 };

/** Rankings past their limit keep the top entries and fold the rest into "N others", which is what a reader can take in */
export const fitChart = (chart: Chart): Chart => {
  const max = chart.kind === 'donut' ? MAX_RANKED.donut : chart.horizontal ? MAX_RANKED.bars : Infinity;
  if (chart.categories.length <= max) return chart;
  const keep = max - 1;
  const others = chart.categories.length - keep;
  return {
    ...chart,
    categories: [...chart.categories.slice(0, keep), `${others} others`],
    series: chart.series.map((s) => ({ ...s, values: [...s.values.slice(0, keep), s.values.slice(keep).reduce((a, b) => a + b, 0)] })),
  };
};

export const NO_DATA = 'nothing to chart for this period.';

/** False when every value is zero or missing, which renderers show as a note rather than an empty frame */
export const hasData = (chart: Chart) => chart.series.some((s) => s.values.some((v) => v > 0));

/** The chart as a standalone SVG document of the given size in points */
export const chartSvg = (chart: Chart, accent: string, width = 500, height = 220) => {
  const colors = palette(accent);
  const title = 20;
  // A donut labels its slices itself; other charts need a key only for two or more series
  const key = legend(chart.kind !== 'donut' && chart.series.length > 1 ? chart.series.map((s) => s.name) : [], colors, width);
  const plotH = height - title - key.height;
  const body =
    chart.kind === 'donut'
      ? donut(chart, colors, width, plotH)
      : chart.horizontal
        ? horizontal(chart, colors, width, plotH)
        : cartesian(chart, colors, width, plotH);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${text(0, 12, chart.title + (chart.unit ? ` (${chart.unit})` : ''), {
    size: 11,
    fill: INK,
    weight: 700,
  })}<g transform="translate(0 ${title})">${body}</g>${key.height ? `<g transform="translate(0 ${height - key.height + 10})">${key.svg}</g>` : ''}</svg>`;
};

/** Height that fits the chart's content, so long rankings get room and short ones stay compact */
export const chartHeight = (chart: Chart) =>
  chart.horizontal ? Math.max(120, 30 + chart.categories.length * (chart.series.length > 1 ? 30 : 24)) : chart.kind === 'donut' ? 190 : 230;
