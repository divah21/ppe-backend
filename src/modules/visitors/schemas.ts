import { z } from 'zod';
import { isoDate, listQuery } from '../../core/http';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const newVisitor = z.object({
  name: z.string({ required_error: 'Enter the visitor’s name' }).trim().min(1, 'Enter the visitor’s name').max(120),
  company: optionalText(120),
  /** ID or phone number, as the site decides */
  idNumber: optionalText(60),
  visitDate: isoDate.optional(),
});

export const visitorIssueBody = z.object({
  /** A visitor recorded before, or a new one */
  visitorId: z.string().uuid().optional(),
  visitor: newVisitor.optional(),
  /** The section hosting the visit; a section rep's own section by default */
  sectionId: z.string().uuid().optional(),
  /** Admin names the department */
  departmentId: z.string().uuid().optional(),
  items: z
    .array(
      z.object({
        ppeItemId: z.string().uuid('Choose a PPE item'),
        size: optionalText(50),
        quantity: z.coerce.number().int('Enter a whole number').min(1, 'Enter at least 1').max(20, 'Enter 20 or fewer'),
      })
    )
    .min(1, 'Add at least one item')
    .max(20),
}).refine((v) => !!v.visitorId !== !!v.visitor, { path: ['visitor'], message: 'Choose a recorded visitor or enter a new one' });
export type VisitorIssueInput = z.infer<typeof visitorIssueBody>;

export const visitorSearchQuery = z.object({ q: z.string().trim().max(100).optional() });

export const visitorIssueListQuery = listQuery(['issuedAt'], {
  departmentId: z.string().uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  /** Only what has not been handed back */
  open: z.enum(['true']).optional(),
});
export type VisitorIssueListQuery = z.infer<typeof visitorIssueListQuery>;

export const visitorReturnBody = z.object({
  /** good goes back on the shelf it came from; damaged is closed without restocking */
  condition: z.enum(['good', 'damaged']),
  note: optionalText(500),
});
export type VisitorReturnInput = z.infer<typeof visitorReturnBody>;
