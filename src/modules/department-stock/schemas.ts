import { z } from 'zod';
import { listQuery } from '../../core/http';
import { ADJUST_REASONS } from '../stock/schemas';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const quantity = z.coerce.number().int('Enter a whole number').min(1, 'Enter at least 1').max(10_000, 'Enter 10,000 or fewer');

export const storeListQuery = listQuery(['name'], {
  departmentId: z.string().uuid().optional(),
  inStock: z.enum(['true', 'false']).optional(),
  lowStock: z.enum(['true']).optional(),
});
export type StoreListQuery = z.infer<typeof storeListQuery>;

export const bulkRequestBody = z.object({
  /** Admin names the department; HODs and department reps always request for their own */
  departmentId: z.string().uuid().optional(),
  comment: optionalText(1000),
  items: z
    .array(z.object({ ppeItemId: z.string().uuid('Choose a PPE item'), size: optionalText(50), quantity }))
    .min(1, 'Add at least one item')
    .max(100),
});
export type BulkRequestInput = z.infer<typeof bulkRequestBody>;

export const STORE_ISSUE_TYPES = ['new', 'replacement', 'annual', 'emergency'] as const;

export const storeIssueBody = z.object({
  employeeId: z.string().uuid('Choose an employee'),
  requestType: z.enum(STORE_ISSUE_TYPES).default('replacement'),
  items: z
    .array(
      z.object({
        lineId: z.string().uuid('Choose a stock line'),
        quantity: z.coerce.number().int('Enter a whole number').min(1, 'Enter at least 1').max(100, 'Enter 100 or fewer'),
        /** Needed when the item is not due yet */
        reason: optionalText(500),
      })
    )
    .min(1, 'Issue at least one item')
    .max(50),
});
export type StoreIssueInput = z.infer<typeof storeIssueBody>;

export const adjustBody = z.object({
  change: z.coerce.number().int('Enter a whole number').refine((n) => n !== 0, 'Enter a change other than 0').refine((n) => Math.abs(n) <= 10_000, 'Enter 10,000 or fewer'),
  reasonCode: z.enum(ADJUST_REASONS),
  note: optionalText(500),
});
export type StoreAdjustInput = z.infer<typeof adjustBody>;

export const returnBody = z.object({ quantity, note: optionalText(500) });
export type StoreReturnInput = z.infer<typeof returnBody>;

/** null clears the minimum, which also stops the line's low-stock alerts */
export const minLevelBody = z.object({
  minLevel: z.coerce.number().int('Enter a whole number').min(0, 'Enter 0 or more').max(10_000, 'Enter 10,000 or fewer').nullable(),
});
export type StoreMinLevelInput = z.infer<typeof minLevelBody>;
