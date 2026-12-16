import { Op, type Transaction } from 'sequelize';
import { inTransaction, models, type Row } from '../../core/db';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { importRow, type ImportRow } from './schemas';
import { localToday, onboardEmployees } from './service';
import { placementChanged, placementOf, recordTransfer, requiredItemIds, retireNotRequired } from './transfer';
import { ROLES } from '../../core/auth';
import { inApp, listed, notify, userIdsWithRole } from '../notifications/store';
import { closeOnExit } from './lifecycle';

export interface ImportIssue {
  /** 0-based position in the submitted rows */
  index: number;
  worksNumber: string | null;
  field: string;
  message: string;
}

interface Planned {
  index: number;
  values: Record<string, unknown>;
  existing: Row | null;
}

const key = (s: string) => s.trim().toUpperCase();

/** name/code -> ids; a name shared by several records is ambiguous and resolves to nothing. */
const lookup = (rows: Row[], ...fields: string[]) => {
  const map = new Map<string, Set<string>>();
  for (const r of rows) {
    for (const f of fields) {
      const v = r[f];
      if (typeof v !== 'string' || !v.trim()) continue;
      const k = key(v);
      if (!map.has(k)) map.set(k, new Set());
      map.get(k)!.add(r.id as string);
    }
  }
  return (name: string) => {
    const ids = map.get(key(name));
    if (!ids) return { id: null, ambiguous: false };
    return ids.size === 1 ? { id: [...ids][0]!, ambiguous: false } : { id: null, ambiguous: true };
  };
};

const rawWorksNumber = (raw: Record<string, unknown>) => {
  const v = raw.worksNumber;
  return v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim();
};

/**
 * Validates every row and resolves sections, job titles and cost centres by name or code.
 * Rows whose works number already exists are updated (only the cells that were filled in).
 */
const plan = async (rawRows: Array<Record<string, unknown>>, t?: Transaction) => {
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  const parsed: Array<{ index: number; row: ImportRow }> = [];

  rawRows.forEach((raw, index) => {
    const result = importRow.safeParse(raw);
    if (result.success) {
      parsed.push({ index, row: result.data });
      return;
    }
    for (const issue of result.error.issues) {
      errors.push({ index, worksNumber: rawWorksNumber(raw), field: String(issue.path[0] ?? 'row'), message: issue.message });
    }
  });

  const seen = new Set<string>();
  const repeated = new Set<number>();
  for (const { index, row } of parsed) {
    if (!seen.has(row.worksNumber)) {
      seen.add(row.worksNumber);
      continue;
    }
    repeated.add(index);
    errors.push({ index, worksNumber: row.worksNumber, field: 'worksNumber', message: 'This works number appears earlier in the file' });
  }

  const [sections, jobTitles, costCentres, existing] = await Promise.all([
    models.Section.findAll({ attributes: ['id', 'name', 'code', 'departmentId'], transaction: t }),
    models.JobTitle.findAll({ attributes: ['id', 'name', 'sectionId'], transaction: t }),
    models.CostCenter.findAll({ attributes: ['id', 'name', 'code', 'departmentId'], transaction: t }),
    models.Employee.findAll({
      where: { worksNumber: { [Op.in]: [...seen] } },
      transaction: t,
      ...(t ? { lock: t.LOCK.UPDATE } : {}),
    }),
  ]);

  const sectionBy = lookup(sections, 'name', 'code');
  const costCentreBy = lookup(costCentres, 'code', 'name');
  const jobTitleIds = new Map(jobTitles.map((j) => [`${j.sectionId}|${key(j.name)}`, j.id as string]));
  const jobTitleSection = new Map(jobTitles.map((j) => [j.id as string, j.sectionId as string]));
  const existingBy = new Map(existing.map((e) => [e.worksNumber as string, e]));
  const sectionDepartment = new Map(sections.map((s) => [s.id as string, (s.departmentId as string | null) ?? null]));
  const costCentreDepartment = new Map(costCentres.map((c) => [c.id as string, (c.departmentId as string | null) ?? null]));
  /** A cost centre tied to another department than the section's does not fit it. */
  const misfits = (costCentreId: string, sectionId: string) => {
    const dept = costCentreDepartment.get(costCentreId);
    return !!dept && dept !== sectionDepartment.get(sectionId);
  };

  const planned: Planned[] = [];
  for (const { index, row } of parsed) {
    if (repeated.has(index)) continue;
    const issue = (field: string, message: string) => ({ index, worksNumber: row.worksNumber, field, message });

    const section = sectionBy(row.section);
    if (!section.id) {
      errors.push(
        issue(
          'section',
          section.ambiguous
            ? `"${row.section}" matches more than one section; use the section code`
            : `Section "${row.section}" was not found`
        )
      );
      continue;
    }

    const current = existingBy.get(row.worksNumber) ?? null;
    let jobTitleId: string | null = null;
    if (row.jobTitle) {
      jobTitleId = jobTitleIds.get(`${section.id}|${key(row.jobTitle)}`) ?? null;
      if (!jobTitleId) warnings.push(issue('jobTitle', `Job title "${row.jobTitle}" is not set up for this section; it is kept as text`));
    }

    let costCenterId: string | null | undefined;
    if (row.costCentre) {
      const cc = costCentreBy(row.costCentre);
      costCenterId = cc.id ?? undefined;
      if (!cc.id)
        warnings.push(
          issue(
            'costCentre',
            cc.ambiguous ? `"${row.costCentre}" matches more than one cost centre; left blank` : `Cost centre "${row.costCentre}" was not found; left blank`
          )
        );
      else if (misfits(cc.id, section.id)) {
        costCenterId = undefined;
        warnings.push(issue('costCentre', `Cost centre "${row.costCentre}" belongs to another department; left blank`));
      }
    } else if (current?.costCenterId && current.sectionId !== section.id && misfits(current.costCenterId as string, section.id)) {
      costCenterId = null;
      warnings.push(issue('costCentre', "The current cost centre belongs to the old department and is cleared"));
    }

    const values: Record<string, unknown> = {
      worksNumber: row.worksNumber,
      firstName: row.firstName,
      lastName: row.lastName,
      sectionId: section.id,
    };
    // A job title given in the file replaces the linked one (unmatched ones are kept as text only).
    // Without one, a linked title that belongs to a different section than the new one is dropped.
    let linkedJobTitle: string | null | undefined;
    if (row.jobTitle) linkedJobTitle = jobTitleId;
    else if (current?.jobTitleId && jobTitleSection.get(current.jobTitleId as string) !== section.id) {
      linkedJobTitle = null;
      if (current.sectionId !== section.id) {
        warnings.push(issue('jobTitle', 'The current job title belongs to the old section and is cleared'));
      }
    }

    const optional: Record<string, unknown> = {
      jobTitle: row.jobTitle,
      jobTitleId: linkedJobTitle,
      costCenterId,
      jobType: row.jobType,
      gender: row.gender,
      contractType: row.contractType,
      email: row.email,
      phoneNumber: row.phoneNumber,
      dateJoined: row.dateJoined,
      dateOfBirth: row.dateOfBirth,
    };
    for (const [k, v] of Object.entries(optional)) if (v !== undefined) values[k] = v;
    // v1 rule: a terminated contract makes the employee inactive. An import never reactivates
    // someone who was deactivated; that stays a deliberate admin action.
    if (row.contractType === 'TERMINATED') values.isActive = false;
    else if (!current) values.isActive = true;
    else if (!current.isActive) {
      warnings.push(issue('worksNumber', 'This employee is inactive and stays inactive; reactivate them from their profile'));
    }

    planned.push({ index, values, existing: current });
  }

  errors.sort((a, b) => a.index - b.index);
  warnings.sort((a, b) => a.index - b.index);
  return { errors, warnings, planned, sectionDepartment };
};

const counts = (planned: Planned[]) => ({
  created: planned.filter((p) => !p.existing).length,
  updated: planned.filter((p) => p.existing).length,
});

export interface ImportOptions {
  dryRun: boolean;
  skipExisting?: boolean;
  sendOnboardingEmails?: boolean;
}

export const importEmployees = async (
  rows: Array<Record<string, unknown>>,
  { dryRun, skipExisting = false, sendOnboardingEmails = false }: ImportOptions,
  actorId: string | null = null
) => {
  // "Skip existing" leaves those rows out entirely: their problems and warnings do not apply
  const existing = skipExisting
    ? new Set(
        (
          await models.Employee.findAll({
            where: { worksNumber: rows.map(rawWorksNumber).filter((v): v is string => !!v) },
            attributes: ['worksNumber'],
          })
        ).map((e) => e.worksNumber as string)
      )
    : new Set<string>();
  const applies = (issue: ImportIssue) => !issue.worksNumber || !existing.has(issue.worksNumber);
  const run = async (t?: Transaction) => {
    const result = await plan(rows, t);
    const planned = skipExisting ? result.planned.filter((p) => !p.existing) : result.planned;
    return {
      ...result,
      planned,
      errors: result.errors.filter(applies),
      warnings: result.warnings.filter(applies),
      skipped: skipExisting ? rows.filter((r) => existing.has(rawWorksNumber(r) ?? '')).length : 0,
    };
  };

  if (dryRun) {
    const { errors, warnings, planned, skipped } = await run();
    return { dryRun: true, valid: errors.length === 0, total: rows.length, ...counts(planned), skipped, errors, warnings };
  }

  const unreturned = { leavers: 0, items: 0 };
  // Receiving department -> the people HR moved into it, for one notice per department
  const arrivals = new Map<string, string[]>();
  const imported = await inTransaction(async (t) => {
    const { errors, warnings, planned, skipped, sectionDepartment } = await run(t);
    if (errors.length > 0) {
      throw new AppError('VALIDATION_FAILED', `${errors.length} problem${errors.length === 1 ? '' : 's'} found. Nothing was imported.`, {
        errors,
      });
    }
    const creates = planned.filter((p) => !p.existing);
    const updates = planned.filter((p) => p.existing);
    const created = creates.length
      ? await models.Employee.bulkCreate(
          creates.map((p) => ({
            dateJoined: localToday(),
            isActive: true,
            ...p.values,
            ...(p.values.isActive === false ? { employmentStatus: 'EXITED', exitDate: localToday(), exitReason: 'contract-ended' } : {}),
          })),
          { transaction: t }
        )
      : [];
    const emailed = sendOnboardingEmails ? created.filter((e) => e.email).map((e) => e.id as string) : [];
    if (emailed.length) {
      // After the commit, so nobody is emailed about a row that was rolled back
      t.afterCommit(() => {
        onboardEmployees(emailed).catch((err: unknown) => logger.warn({ err }, 'Onboarding emails after import failed'));
      });
    }
    let itemsNotRequired = 0;
    let exited = 0;
    for (const p of updates) {
      const row = p.existing!;
      const from = placementOf(row);
      const moving = placementChanged(from, placementOf({ ...row.get({ plain: true }), ...p.values }));
      // HR's file is the authority on the new role, so what the old role needed and the new one does not
      // leaves renewals at once
      const before = moving ? await requiredItemIds(t, row.id) : [];
      const leaving = p.values.isActive === false && row.employmentStatus !== 'EXITED';
      await row.update(p.values, { transaction: t });
      if (leaving) {
        const exit = { date: localToday(), reason: 'contract-ended' as const, note: 'Marked TERMINATED in the HR import' };
        const { closedAllocations } = await closeOnExit(t, row.id, exit, actorId);
        if (closedAllocations > 0) {
          unreturned.leavers += 1;
          unreturned.items += closedAllocations;
        }
        // Per employee, so the exit shows in their transcript
        await models.AuditLog.create({ action: 'EMPLOYEE_EXIT', entityType: 'Employee', entityId: row.id, userId: actorId, meta: exit }, { transaction: t });
        exited += 1;
      }
      const moved = await recordTransfer(t, row.id, from, placementOf(row), { actorId, departments: sectionDepartment });
      if (moved) itemsNotRequired += await retireNotRequired(t, row.id, { onlyItemIds: before });
      const still = row.isActive && row.employmentStatus !== 'EXITED';
      const into = moved?.departmentChanged && still ? sectionDepartment.get(row.sectionId as string) : null;
      if (into) arrivals.set(into, [...(arrivals.get(into) ?? []), `${row.firstName} ${row.lastName} (${row.worksNumber})`]);
    }
    return { dryRun: false, valid: true, total: rows.length, ...counts(planned), itemsNotRequired, exited, skipped, errors: [] as ImportIssue[], warnings };
  });
  if (unreturned.items > 0) inApp(() => noticeImportLeavers(actorId, unreturned));
  if (arrivals.size > 0) inApp(() => noticeImportArrivals(actorId, arrivals));
  return imported;
};

/** One notice per receiving department rather than one per person moved. */
const noticeImportArrivals = async (actorId: string | null, arrivals: Map<string, string[]>) => {
  const departments = await models.Department.findAll({ where: { id: [...arrivals.keys()] }, attributes: ['id', 'name'] });
  await Promise.all(
    departments.map(async (d) => {
      const people = arrivals.get(d.id as string)!;
      return notify(
        await userIdsWithRole([ROLES.HOD, ROLES.DEPARTMENT_REP], { departmentId: d.id as string }),
        {
          type: 'employee.transferred',
          title: `HR import: ${people.length} ${people.length === 1 ? 'person' : 'people'} moved into ${d.name}`,
          body: `${listed(people)}. Check their PPE against the new matrix.`,
          link: `/v2/employees?departmentId=${d.id}`,
          entityType: 'Department',
          entityId: d.id as string,
        },
        actorId
      );
    })
  );
};

/** One notice per import rather than one per leaver. */
const noticeImportLeavers = async (actorId: string | null, { leavers, items }: { leavers: number; items: number }) =>
  notify(
    await userIdsWithRole([ROLES.STORES, ROLES.SHEQ]),
    {
      type: 'employee.exited',
      title: `HR import: ${leavers} ${leavers === 1 ? 'leaver' : 'leavers'} left with ${items} PPE ${items === 1 ? 'item' : 'items'} not returned`,
      body: 'Their PPE transcripts list the items.',
      link: '/v2/employees?status=exited',
    },
    actorId
  );
