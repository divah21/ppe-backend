import { z } from 'zod';
import { listQuery } from '../../core/http';
import { REQUEST_STATUSES, REQUEST_TYPES, VIEWS } from './workflow';

const filters = {
  view: z.enum(VIEWS).default('all'),
  status: z.enum(REQUEST_STATUSES).optional(),
  type: z.enum(REQUEST_TYPES).optional(),
  departmentId: z.string().uuid().optional(),
  sectionId: z.string().uuid().optional(),
  employeeId: z.string().uuid().optional(),
};

export const requestListQuery = listQuery(['createdAt', 'updatedAt', 'status', 'requestType'], filters);
export type RequestListQuery = z.infer<typeof requestListQuery>;

export const requestCountsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  ...filters,
});
export type RequestCountsQuery = z.infer<typeof requestCountsQuery>;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

export const requestItemBody = z.object({
  ppeItemId: z.string().uuid('Choose a PPE item'),
  quantity: z.coerce.number().int('Enter a whole number').min(1, 'Enter at least 1').max(100, 'Enter 100 or fewer'),
  size: optionalText(50),
  reason: optionalText(500),
});

export const createRequestBody = z
  .object({
    employeeId: z.string().uuid('Choose an employee').optional(),
    /** An emergency issue to someone with no employee record, such as a visitor or contractor */
    visitor: z
      .object({
        name: z.string({ required_error: 'Enter the visitor’s name' }).trim().min(1, 'Enter the visitor’s name').max(120),
        company: optionalText(120),
        sectionId: z.string().uuid().optional(),
      })
      .optional(),
    requestType: z.enum(REQUEST_TYPES).default('replacement'),
    comment: optionalText(1000),
    /**
     * The section rep confirmed the PPE is needed and the details are right. Their submission then
     * counts as the section rep approval and the request goes straight to the HOD.
     */
    confirmed: z.boolean().optional(),
    items: z
      .array(requestItemBody)
      .min(1, 'Add at least one item')
      .max(50, 'Add 50 items or fewer'),
  })
  .superRefine((v, ctx) => {
    if (!v.employeeId && !v.visitor) ctx.addIssue({ code: 'custom', path: ['employeeId'], message: 'Choose an employee' });
    if (v.employeeId && v.visitor)
      ctx.addIssue({ code: 'custom', path: ['visitor'], message: 'Choose an employee or a visitor, not both' });
  });
export type CreateRequestInput = z.infer<typeof createRequestBody>;

export const approveBody = z.object({ comment: optionalText(1000) });

export const rejectBody = z.object({
  reason: z.string({ required_error: 'Give a reason' }).trim().min(1, 'Give a reason').max(1000),
});

export const cancelBody = z.object({ reason: optionalText(1000) });

export const SUBSTITUTION_REASONS = ['size-unavailable', 'item-unavailable', 'employee-preference', 'other'] as const;
export type SubstitutionReason = (typeof SUBSTITUTION_REASONS)[number];

export const fulfilBody = z.object({
  items: z
    .array(
      z.object({
        requestItemId: z.string().uuid(),
        stockId: z.string().uuid('Choose a stock line'),
        quantity: z.coerce.number().int('Enter a whole number').min(1, 'Enter at least 1').max(1000),
        /** What the client saw already issued on the item; a mismatch means someone issued meanwhile */
        issued: z.number().int().min(0).optional(),
        /** Why another item or size was issued than the one requested */
        substitutionReason: z.enum(SUBSTITUTION_REASONS).optional(),
      })
    )
    .min(1, 'Issue at least one item')
    .max(100),
  note: optionalText(1000),
});
export type FulfilInput = z.infer<typeof fulfilBody>;

export const backOrderBody = z.object({
  items: z
    .array(z.object({ requestItemId: z.string().uuid(), backOrdered: z.boolean(), note: optionalText(500) }))
    .min(1)
    .max(100),
});
export type BackOrderInput = z.infer<typeof backOrderBody>;

export const queueQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(100).optional(),
  /** ready: stock covers every owed line; partial: some; short: none; back-ordered: Stores marked it waiting */
  availability: z.enum(['ready', 'partial', 'short', 'back-ordered']).optional(),
});
export type QueueQuery = z.infer<typeof queueQuery>;

export const substituteQuery = z.object({ q: z.string().trim().min(2, 'Type at least 2 letters').max(100) });

export const employeeSearchQuery = z.object({ q: z.string().trim().max(100).optional() });
export const employeeIdParam = z.object({ employeeId: z.string().uuid() });
