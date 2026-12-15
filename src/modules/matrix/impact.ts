import type { Transaction } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { inTransaction, models, sequelize, type Row } from '../../core/db';
import { HELD_STATUSES } from '../allocations/rules';
import { requiredItemIds } from '../employees/transfer';
import type { JobTitleSaveInput, SectionSaveInput } from './schemas';
import { lockOwners, writeJobTitleMatrix, writeSectionMatrix } from './service';

export type MatrixChange = { kind: 'job-titles'; input: JobTitleSaveInput } | { kind: 'sections'; input: SectionSaveInput };

type ItemImpact = { id: string; name: string; employees: number };

export interface MatrixImpact {
  /** Active employees who get PPE from the changed matrices */
  employees: number;
  /** Items people now need, with how many */
  added: ItemImpact[];
  /** Items people hold that their matrix no longer requires, with how many hold them */
  notRequired: ItemImpact[];
}

export const ownerIds = (c: MatrixChange) => [
  ...new Set(c.kind === 'sections' ? [...c.input.upserts, ...c.input.deletes].map((e) => e.sectionId) : [...c.input.upserts, ...c.input.deletes].map((e) => e.jobTitleId)),
];

const write = (t: Transaction, auth: AuthContext, c: MatrixChange) =>
  c.kind === 'sections' ? writeSectionMatrix(t, auth, c.input) : writeJobTitleMatrix(t, auth, c.input);

/** Active employees whose matrix comes from these owners, including job titles that fall back to one as their PPE category. */
const affectedEmployees = async (c: MatrixChange, ids: string[], t: Transaction) => {
  const owner =
    c.kind === 'sections'
      ? { sectionId: ids }
      : { jobTitleId: [...ids, ...(await models.JobTitle.findAll({ attributes: ['id'], where: { ppeCategoryId: ids }, transaction: t })).map((j) => j.id as string)] };
  return models.Employee.findAll({ attributes: ['id', 'sectionId', 'jobTitleId', 'jobTitle'], where: { isActive: true, ...owner }, transaction: t });
};

/**
 * Required items per employee. They depend only on placement, so each is computed once. The
 * legacy job title text is part of it: an empty job-title matrix falls back to rows held by that text.
 */
const requiredFor = async (employees: Row[], t: Transaction) => {
  const byPlacement = new Map<string, Promise<string[]>>();
  const result = new Map<string, Set<string>>();
  for (const e of employees) {
    const key = `${e.sectionId}|${e.jobTitleId ?? ''}|${((e.jobTitle as string | null) ?? '').trim().toLowerCase()}`;
    if (!byPlacement.has(key)) byPlacement.set(key, requiredItemIds(t, e.id as string));
    result.set(e.id as string, new Set(await byPlacement.get(key)!));
  }
  return result;
};

const named = async (counts: Map<string, number>, t: Transaction): Promise<ItemImpact[]> => {
  if (!counts.size) return [];
  const items = await models.PPEItem.findAll({ attributes: ['id', 'name'], where: { id: [...counts.keys()] }, transaction: t });
  return items
    .map((i) => ({ id: i.id as string, name: i.name as string, employees: counts.get(i.id as string)! }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * Saves a matrix change. A preview also works out who it affects; a save with retire marks held
 * items people no longer need as not-required, as a transfer does, so they leave renewals and
 * compliance. A plain save only writes.
 */
const applyChange = async (t: Transaction, auth: AuthContext, c: MatrixChange, mode: 'preview' | 'save') => {
  if (mode === 'save' && !c.input.retire) return { saved: await write(t, auth, c), retired: 0, impact: null };

  const ids = ownerIds(c);
  // Locked before the "before" read, so a concurrent save cannot slip a change in between
  await lockOwners(auth, c.kind === 'sections' ? 'Section' : 'JobTitle', ids, t);
  const employees = await affectedEmployees(c, ids, t);
  const before = await requiredFor(employees, t);
  const saved = await write(t, auth, c);
  const after = await requiredFor(employees, t);

  const added = new Map<string, number>();
  const dropped = new Map<string, Set<string>>();
  for (const e of employees) {
    const was = before.get(e.id as string)!;
    const now = after.get(e.id as string)!;
    for (const item of now) if (!was.has(item)) added.set(item, (added.get(item) ?? 0) + 1);
    // An empty matrix says nothing about what is no longer needed, as for transfers
    const gone = now.size ? [...was].filter((item) => !now.has(item)) : [];
    if (gone.length) dropped.set(e.id as string, new Set(gone));
  }

  const held = dropped.size
    ? (
        await models.Allocation.findAll({
          attributes: ['id', 'employeeId', 'ppeItemId'],
          where: { employeeId: [...dropped.keys()], status: HELD_STATUSES, ppeItemId: [...new Set([...dropped.values()].flatMap((s) => [...s]))] },
          transaction: t,
        })
      ).filter((a) => dropped.get(a.employeeId as string)!.has(a.ppeItemId as string))
    : [];

  if (mode === 'save') {
    const [retired] = held.length
      ? await models.Allocation.update({ status: 'not-required' }, { where: { id: held.map((a) => a.id as string), status: HELD_STATUSES }, transaction: t })
      : [0];
    return { saved, retired, impact: null };
  }

  const holders = new Map<string, number>();
  for (const a of held) holders.set(a.ppeItemId as string, (holders.get(a.ppeItemId as string) ?? 0) + 1);
  const impact: MatrixImpact = { employees: employees.length, added: await named(added, t), notRequired: await named(holders, t) };
  return { saved, retired: 0, impact };
};

/** What saving would change, without saving it. */
export const previewMatrixChange = async (auth: AuthContext, change: MatrixChange) => {
  const t = await sequelize.transaction();
  try {
    return (await applyChange(t, auth, change, 'preview')).impact!;
  } finally {
    await t.rollback();
  }
};

export const saveMatrixChange = async (auth: AuthContext, change: MatrixChange) => {
  const { saved, retired } = await inTransaction((t) => applyChange(t, auth, change, 'save'));
  return { ...saved, retired };
};
