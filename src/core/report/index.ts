export * from './types';
export { loadBrand, readLogo, saveLogo, removeLogo, sniffImage, imageSize, LOGO_MAX_BYTES } from './brand';
export { chartSvg } from './chart';
export { renderPdf } from './pdf';
export { renderDocx } from './docx';
export { markdownSections, toMarkdown } from './markdown';
export { prepare } from './theme';
export { longDate, formatMoney, formatCount, formatPct } from './format';

import { chartHeight, chartSvg } from './chart';
import { prepare } from './theme';
import type { Block, Brand, ReportDoc, Section } from './types';

/** The document for the web preview, with each chart's SVG drawn the same way as in print */
export const withChartSvgs = (doc: ReportDoc, accent: Brand['accent']): ReportDoc => {
  const block = (b: Block): Block => (b.kind === 'chart' ? { ...b, svg: chartSvg(b.chart, accent, 520, chartHeight(b.chart)) } : b);
  const section = (s: Section): Section => ({ ...s, blocks: s.blocks.map(block), sections: s.sections?.map(section) });
  const prepared = prepare(doc);
  return { ...prepared, sections: prepared.sections.map(section) };
};
