import { Op, type Transaction } from 'sequelize';
import { models, sequelize } from '../../core/db';
import { AppError } from '../../core/errors';
import { HELD_STATUSES } from '../allocations/rules';
import { TERMINAL } from '../requests/workflow';
import { settleNotices } from '../notifications/store';

export const EXIT_REASONS = ['resigned', 'dismissed', 'contract-ended', 'retired', 'deceased', 'transferred-out', 'other'] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];

export interface ExitInput {
  date: string;
  reason: ExitReason;
  note?: string | null;
}

/**
 * Closes everything open for someone who left: open requests are cancelled and held PPE is closed
 * on exit (Stores can still record its return). History stays as it was.
 */
export const closeOnExit = async (t: Transaction, employeeId: string, input: ExitInput, actorId: string | null) => {
  await sequelize.query(
    `UPDATE move_requests SET status = 'cancelled', decided_by_id = :actorId, decided_at = NOW(), decision_note = 'The employee left'
      WHERE employee_id = :employeeId AND status = 'pending'`,
    { transaction: t, replacements: { employeeId, actorId } }
  );
  const open = { employeeId, status: { [Op.notIn]: TERMINAL } };
  const cancelledIds = (await models.Request.findAll({ attributes: ['id'], where: open, transaction: t })).map((r) => r.id as string);
  const [cancelledRequests] = await models.Request.update(
    { status: 'cancelled', rejectionReason: 'Employee left the company', rejectedById: actorId, rejectedAt: new Date() },
    { where: open, transaction: t }
  );
  await settleNotices('request.approval', cancelledIds, t);
  // Nothing is replaced for someone who left; the reports stay as a record
  await models.FailureReport.update(
    { status: 'resolved', actionTaken: 'Closed: the employee left the company' },
    { where: { employeeId, status: { [Op.notIn]: ['resolved', 'replaced'] } }, transaction: t }
  );
  const [closedAllocations] = await models.Allocation.update(
    { status: 'closed-on-exit' },
    { where: { employeeId, status: HELD_STATUSES }, transaction: t }
  );
  await models.Employee.update(
    {
      isActive: false,
      employmentStatus: 'EXITED',
      exitDate: input.date,
      exitReason: input.reason,
      exitNote: input.note ?? null,
      exitedById: actorId,
    },
    { where: { id: employeeId }, transaction: t }
  );
  // Accounts are left to an admin to close, but the exit says how many are still open
  const openAccounts = await models.User.count({ where: { employeeId, isActive: true }, transaction: t });
  return { cancelledRequests, closedAllocations, openAccounts };
};

/** Nothing is issued or renewed for someone suspended or gone. */
export const assertEmployable = async (t: Transaction, employeeId: string | null | undefined) => {
  if (!employeeId) return;
  const employee = await models.Employee.findByPk(employeeId, { attributes: ['isActive'], transaction: t });
  if (employee?.isActive === false) {
    throw new AppError('INVALID_TRANSITION', 'This employee has left or is suspended, so nothing is issued or renewed for them');
  }
};
