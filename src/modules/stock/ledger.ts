import type { Transaction } from 'sequelize';

export const MOVEMENT_TYPES = ['OPENING', 'RECEIPT', 'ISSUE', 'RETURN', 'ADJUST', 'WRITE_OFF', 'TRANSFER'] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

/** How the stock ledger labels a quantity change; the signed-in user is recorded by default. */
export interface Movement {
  type?: MovementType;
  reason?: string | null;
  requestId?: string;
  allocationId?: string;
  failureId?: string;
}

type Options = { transaction?: Transaction; movement?: Movement };

// Typed view of the shared JS helper, which v1 routes use too
// eslint-disable-next-line @typescript-eslint/no-require-imports
const helper = require('../../../helpers/stock_helper') as {
  deductStock: (id: string, quantity: number, options?: Options) => Promise<number | null>;
  restoreStock: (id: string, quantity: number, options?: Options) => Promise<number | null>;
  noteMovement: (movement: Movement, options: { transaction: Transaction }) => Promise<void>;
  adjustmentType: (reasonCode?: string | null) => 'ADJUST' | 'WRITE_OFF';
};

export const { deductStock, restoreStock, noteMovement, adjustmentType } = helper;
