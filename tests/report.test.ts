import { Resvg } from '@resvg/resvg-js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chartSvg, imageSize, loadBrand, markdownSections, prepare, readLogo, renderDocx, renderPdf, saveLogo, removeLogo, toMarkdown } from '../src/core/report';
import type { Brand, Chart, ReportDoc } from '../src/core/report';
import { prepareV2 } from '../src/v2';
import { app, createFixtures, signIn, write } from './helpers';

const fx = createFixtures();
const png = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#1F3A5F"/></svg>').render().asPng();
const brand: Brand = { organisation: 'Breckridge Investments', site: 'Pickstone Peerless Mine', address: ['121 Borrowdale Road', 'Harare'], footer: 'Check the system for the latest version.', accent: '#1F3A5F', currency: 'USD', logo: { type: 'image/png', data: png } };

const BAR: Chart = { kind: 'bar', title: 'Spend by department', unit: 'USD', categories: ['Processing', 'Mining <Ops>'], series: [{ name: 'Spend', values: [2398.1, 955] }] };

const doc: ReportDoc = {
  title: 'PPE Spend Report',
  subtitle: '1 Nov 2026 to 30 Nov 2026',
  meta: [{ label: 'Prepared for', value: 'A Manager (Admin)' }],
  notice: 'Figures are computed by the PPE System.',
  sections: [
    { id: 'summary', title: 'Summary', blocks: [{ kind: 'kpis', items: [{ label: 'Spend', value: 'USD 4,132.10', tone: 'warn' }] }, { kind: 'paragraph', text: 'Spend rose to **USD 4,132.10** ≥ target.' }] },
    {
      id: 'spend',
      title: 'Spend',
      blocks: [],
      sections: [
        {
          id: 'spend.department',
          title: 'By department',
          blocks: [
            { kind: 'chart', chart: BAR },
            { kind: 'chart', chart: { kind: 'donut', title: 'Share', categories: ['A', 'B'], series: [{ name: 'Spend', values: [3, 1] }] } },
            { kind: 'table', columns: [{ header: 'Department' }, { header: 'Spend', align: 'right' }], rows: Array.from({ length: 60 }, (_, i) => [`Dept ${i}`, 'USD 1.00']), total: ['Total', 'USD 60.00'], source: 'PPE issued in November' },
          ],
        },
      ],
    },
    { title: 'Recommended actions', blocks: [{ kind: 'actions', rows: [{ issue: 'Short stock', recommendation: 'Order boots', owner: 'Stores', due: '20 Dec 2026', priority: 'high', status: 'open' }] }, { kind: 'callout', tone: 'bad', title: 'Gap', text: 'Two items short.' }] },
  ],
};

describe('report engine', () => {
  it('draws charts as SVG with their labels escaped', () => {
    const svg = chartSvg(BAR, '#1F3A5F');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('Mining &lt;Ops&gt;');
    expect(svg).not.toContain('<Ops>');
  });

  it('renders a branded, multi-page PDF and a Word document', async () => {
    const pdf = await renderPdf(doc, brand);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // The 60-row table runs past the first page
    expect(Number(/\/Count (\d+)/.exec(pdf.toString('latin1'))?.[1])).toBeGreaterThan(1);
    const docx = await renderDocx(doc, brand);
    expect(docx.subarray(0, 2).toString()).toBe('PK');
    expect(await renderPdf({ title: 'Empty', sections: [] }, { ...brand, logo: null })).toBeInstanceOf(Buffer);
  });

  it('reads markdown into sections and writes a document back as markdown', () => {
    const sections = markdownSections('# Title\n\nIntro text.\n\n## 2.0 Figures\n\n| Item | Qty |\n|---|---:|\n| Gloves | 3 |\n| **Total** | **3** |\n\n*Source: stock count*\n\n### Detail\n\n- one\n- two');
    expect(sections.map((s) => s.title)).toEqual(['Overview', 'Figures']);
    expect(sections[1]!.blocks[0]).toMatchObject({ kind: 'table', rows: [['Gloves', '3']], total: ['**Total**', '**3**'], source: 'stock count' });
    expect(sections[1]!.sections![0]).toMatchObject({ title: 'Detail', blocks: [{ kind: 'bullets', items: ['one', 'two'] }] });
    const md = toMarkdown(doc);
    expect(md).toContain('## Spend');
    expect(md).toContain('### By department');
    expect(md).toContain('| Processing | 2398.1 |');
    expect(md).toContain('| Mining <Ops> | 955 |');
    expect(md).toContain('| Issue | Recommendation | By whom | By when | Priority |\n| --- | --- | --- | --- | --- |');
    expect(md).toContain('| Short stock | Order boots | Stores | 20 Dec 2026 | high |');
  });

  it('prepares a document so renderers never meet ragged rows, empty charts or empty sections', async () => {
    const ready = prepare({
      title: 'T',
      sections: [
        { title: 'Table', blocks: [{ kind: 'table', columns: [{ header: 'A' }, { header: 'B' }], rows: [['1', '2', '3'], ['4']] }] },
        { title: 'Quiet', blocks: [{ kind: 'chart', chart: { kind: 'bar', title: 'Renewals', categories: ['Jan'], series: [{ name: 'Units', values: [0] }] } }] },
        { title: 'Parent', blocks: [], sections: [{ title: 'Empty child', blocks: [] }] },
        { title: 'Ranking', blocks: [{ kind: 'chart', chart: { kind: 'donut', title: 'Types', categories: 'abcdefghij'.split(''), series: [{ name: 'n', values: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1] }] } }] },
      ],
    });
    expect(ready.sections.map((s) => s.title)).toEqual(['Table', 'Quiet', 'Ranking']);
    expect(ready.sections[0]!.blocks[0]).toMatchObject({ rows: [['1', '2'], ['4', '']] });
    expect(ready.sections[1]!.blocks[0]).toMatchObject({ kind: 'callout', text: 'Renewals: nothing to chart for this period.' });
    expect(ready.sections[2]!.blocks[0]).toMatchObject({ chart: { categories: ['a', 'b', 'c', 'd', 'e', 'f', 'g', '3 others'], series: [{ values: [10, 9, 8, 7, 6, 5, 4, 6] }] } });
    // A model's ragged markdown table renders rather than failing the download
    const ragged = { title: 'R', sections: markdownSections('## Data\n\n| Item | Spend |\n|---|---|\n| Boots | USD 10 | 12% |') };
    expect((await renderPdf(ragged, brand)).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await renderDocx(ragged, brand)).subarray(0, 2).toString()).toBe('PK');
  });

  it('reads an image size only from a whole image', () => {
    expect(imageSize(png)).toEqual({ width: 40, height: 20 });
    expect(imageSize(png.subarray(0, 12))).toBeNull();
    expect(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2]))).toBeNull();
  });
});

describe('branding logo', () => {
  let saved: Awaited<ReturnType<typeof readLogo>>;
  let admin: Awaited<ReturnType<typeof signIn>>;
  let sheq: Awaited<ReturnType<typeof signIn>>;

  beforeAll(async () => {
    await prepareV2();
    saved = await readLogo();
    admin = await signIn((await fx.user('admin')).username);
    sheq = await signIn((await fx.user('sheq')).username);
  });

  afterAll(async () => {
    if (saved) await saveLogo(saved.data, saved.type, (await fx.user('admin')).id as string);
    else await removeLogo();
    await fx.cleanup();
  });

  it('lets an admin upload a PNG that every report and the public logo address then use', async () => {
    expect((await write(sheq, 'put', '/api/v2/branding/logo').send({ data: png.toString('base64') })).status).toBe(403);
    const bad = await write(admin, 'put', '/api/v2/branding/logo').send({ data: Buffer.from('<svg/>').toString('base64') });
    expect(bad.status).toBe(422);
    const cut = await write(admin, 'put', '/api/v2/branding/logo').send({ data: png.subarray(0, 12).toString('base64') });
    expect(cut.status).toBe(422);

    const res = await write(admin, 'put', '/api/v2/branding/logo').send({ data: `data:image/png;base64,${png.toString('base64')}` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const pub = await request(app).get('/api/v2/branding/logo').buffer(true);
    expect(pub.status).toBe(200);
    expect(pub.headers['content-type']).toContain('image/png');
    expect((await loadBrand()).logo?.data.equals(png)).toBe(true);

    expect((await write(admin, 'delete', '/api/v2/branding/logo')).status).toBe(200);
    expect((await request(app).get('/api/v2/branding/logo')).status).toBe(404);
    expect((await loadBrand()).logo).toBeNull();
  });
});
