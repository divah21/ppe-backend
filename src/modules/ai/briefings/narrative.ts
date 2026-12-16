import { z } from 'zod';
import { longDate, type Section } from '../../../core/report';
import type { Briefing, Narrative } from './types';

const text = (max: number) => z.string().trim().max(max);
const narrativeSchema = z.object({
  summary: text(6000),
  analysis: z.record(text(5000)).default({}),
  observations: z.array(text(800)).max(8).default([]),
  actions: z
    .array(
      z.object({
        issue: text(300),
        recommendation: text(400),
        owner: text(80),
        // Asked for as 5 Mar 2026, but models often reply in ISO
        due: text(40).transform((d) => (/^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T12:00:00Z`).toISOString().startsWith(d) ? longDate(d) : d)),
        priority: z.enum(['high', 'medium', 'low']).optional(),
      }),
    )
    .max(10)
    .default([]),
  focus: z.array(text(300)).max(6).default([]),
});

/** The model's reply as a narrative, or null when it is not the JSON asked for */
export const parseNarrative = (reply: string): Narrative | null => {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = narrativeSchema.safeParse(JSON.parse(reply.slice(start, end + 1)));
    return parsed.success ? { ...parsed.data, actions: parsed.data.actions.map((a) => ({ ...a, status: 'open' as const })) } : null;
  } catch {
    return null;
  }
};

/** Section ids and titles, so the model knows where its analysis will go */
export const outline = (sections: Section[], depth = 0): string[] =>
  sections.flatMap((s) => [...(s.id ? [`${'  '.repeat(depth)}- ${s.id}: ${s.title}`] : []), ...outline(s.sections ?? [], depth + 1)]);

/** Places Abi's words next to the system's figures; with no narrative the figures stand alone */
export const compose = (briefing: Briefing, narrative: Narrative | null): Section[] => {
  const place = (s: Section): Section => {
    const words = narrative && s.id ? (s.id === 'summary' ? narrative.summary : narrative.analysis[s.id]) : undefined;
    const paragraphs = (words ?? '')
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((t) => ({ kind: 'paragraph' as const, text: t }));
    return { ...s, blocks: [...s.blocks, ...paragraphs], sections: s.sections?.map(place) };
  };
  const sections = briefing.sections.map(place);
  if (narrative?.observations.length) sections.push({ id: 'observations', title: 'Observations', blocks: [{ kind: 'bullets', items: narrative.observations }] });
  if (narrative?.actions.length) sections.push({ id: 'actions', title: 'Recommended actions', blocks: [{ kind: 'actions', rows: narrative.actions }] });
  if (narrative?.focus.length) sections.push({ id: 'focus', title: 'Focus for the next period', blocks: [{ kind: 'bullets', items: narrative.focus, numbered: true }] });
  return sections;
};
