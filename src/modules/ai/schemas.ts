import { z } from 'zod';
import { isoDate } from '../../core/http';
import { MAX_PROMPT, PROMPT_KEYS } from './prompts';

export const chatBody = z.object({
  messages: z
    .array(
      z.discriminatedUnion('role', [
        z.object({ role: z.literal('user'), content: z.string().trim().min(1).max(4000) }),
        // Answers come back as history and can run long with tables
        z.object({ role: z.literal('assistant'), content: z.string().trim().min(1).max(30_000) }),
      ])
    )
    .min(1)
    .max(20)
    .refine((m) => m[0]?.role === 'user' && m[m.length - 1]?.role === 'user', 'The conversation must start and end with a question'),
});
export type ChatInput = z.infer<typeof chatBody>;

const REPORT_TEMPLATES = ['compliance', 'spend', 'failures', 'anomalies', 'custom'] as const;

export const reportBody = z
  .object({
    template: z.enum(REPORT_TEMPLATES),
    from: isoDate,
    to: isoDate,
    /** What the report should cover; required for a custom report */
    brief: z.string().trim().max(2000).optional(),
  })
  .refine((r) => r.from <= r.to, { message: 'The start date must be on or before the end date', path: ['to'] })
  .refine((r) => r.template !== 'custom' || (r.brief?.length ?? 0) >= 10, { message: 'Say what the report should cover', path: ['brief'] });
export type ReportInput = z.infer<typeof reportBody>;

export const downloadQuery = z.object({ format: z.enum(['docx', 'pdf']).default('docx') });

export const messageBody = z.object({
  content: z.string().trim().min(1).max(4000),
  /** The app page the question was asked from, e.g. by the side panel; only a path, so no page text reaches the prompt */
  page: z
    .string()
    .trim()
    .max(120)
    .regex(/^\/v2(\/[\w-]+)*\/?$/, 'Not an app page')
    .optional(),
});
export type MessageInput = z.infer<typeof messageBody>;

export const conversationListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

export const renameBody = z.object({ title: z.string().trim().min(1).max(120) });

export const promptParam = z.object({ key: z.enum(PROMPT_KEYS) });
export const promptVersionParam = promptParam.extend({ version: z.coerce.number().int().min(1) });
const promptContent = z.string().trim().min(20, 'Write at least a sentence or two').max(MAX_PROMPT);
export const promptDraftBody = z.object({ content: promptContent, note: z.string().trim().max(300).optional() });
export const promptTestBody = z.object({ content: promptContent, sample: z.string().trim().max(500).optional() });
