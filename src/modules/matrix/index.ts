import { Router, type Request, type RequestHandler } from 'express';
import { audit, skipAudit } from '../../core/audit';
import { authenticate, getAuth, requireRole, type Role } from '../../core/auth';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { JOB_TITLE_EDITORS, SECTION_EDITORS } from './policy';
import { ownerIds, previewMatrixChange, saveMatrixChange, type MatrixChange } from './impact';
import { copyMatrix, importMatrix, matrixSummary } from './tools';
import {
  type MatrixKind,
  eligibilityQuery,
  jobTitleMatrixQuery,
  kindParam,
  matrixCopyBody,
  matrixImportBody,
  jobTitleSaveBody,
  sectionMatrixQuery,
  sectionOptionsQuery,
  sectionSaveBody,
} from './schemas';
import {
  deleteJobTitleEntry,
  deleteSectionEntry,
  getEligibility,
  getJobTitleMatrix,
  getSectionMatrix,
  listJobTitleMatrix,
  listSectionMatrix,
  ppeItemOptions,
  sectionOptions,
} from './service';

const router = Router();
router.use(authenticate);

const EDITORS: Record<MatrixKind, readonly Role[]> = { 'job-titles': JOB_TITLE_EDITORS, sections: SECTION_EDITORS };
const TABLES: Record<MatrixKind, string> = { 'job-titles': 'job_title_ppe_matrix', sections: 'section_ppe_matrix' };
/** Who may change a matrix depends on which one: job titles or sections. */
const editorsOf: RequestHandler = (req, res, next) => requireRole(...EDITORS[parse(kindParam, req.params).kind])(req, res, next);

router.get(
  '/:kind/summary',
  route(async (req, res) => ok(res, await matrixSummary(getAuth(req), parse(kindParam, req.params).kind)))
);

router.post(
  '/:kind/import',
  editorsOf,
  route(async (req, res) => {
    const { kind } = parse(kindParam, req.params);
    const input = parse(matrixImportBody, req.body);
    const report = await importMatrix(getAuth(req), kind, input);
    if ('saved' in report) await audit(req, 'MATRIX_IMPORT', TABLES[kind], null, { ...report.saved, replace: input.replace });
    else skipAudit(req);
    return ok(res, report, 'saved' in report ? 201 : 200);
  })
);

const changeOf = (req: Request): MatrixChange => {
  const { kind } = parse(kindParam, req.params);
  return kind === 'sections' ? { kind, input: parse(sectionSaveBody, req.body) } : { kind, input: parse(jobTitleSaveBody, req.body) };
};

// Who a pending change affects, shown before saving it
router.post(
  '/:kind/impact',
  editorsOf,
  route(async (req, res) => {
    const change = changeOf(req);
    skipAudit(req);
    return ok(res, await previewMatrixChange(getAuth(req), change));
  })
);

router.put(
  '/:kind/entries',
  editorsOf,
  route(async (req, res) => {
    const change = changeOf(req);
    const result = await saveMatrixChange(getAuth(req), change);
    await audit(req, 'MATRIX_SAVE', TABLES[change.kind], null, {
      ...result,
      [change.kind === 'sections' ? 'sectionIds' : 'jobTitleIds']: ownerIds(change),
    });
    return ok(res, result);
  })
);

router.post(
  '/:kind/copy',
  editorsOf,
  route(async (req, res) => {
    const { kind } = parse(kindParam, req.params);
    const input = parse(matrixCopyBody, req.body);
    const result = await copyMatrix(getAuth(req), kind, input);
    await audit(req, 'MATRIX_COPY', TABLES[kind], input.fromId, { ...result, toIds: input.toIds, replace: input.replace });
    return ok(res, result);
  })
);

router.get(
  '/eligibility',
  route(async (req, res) => ok(res, await getEligibility(getAuth(req), parse(eligibilityQuery, req.query).employeeId)))
);

router.get('/options/ppe-items', route(async (_req, res) => ok(res, await ppeItemOptions())));

router.get(
  '/options/sections',
  route(async (req, res) => ok(res, await sectionOptions(getAuth(req), parse(sectionOptionsQuery, req.query).departmentId)))
);

/* Job-title matrix */

router.get(
  '/job-titles',
  route(async (req, res) => {
    const q = parse(jobTitleMatrixQuery, req.query);
    const { rows, count } = await listJobTitleMatrix(getAuth(req), q);
    return paged(res, rows, count, q);
  })
);

router.get(
  '/job-titles/:id',
  route(async (req, res) => ok(res, await getJobTitleMatrix(getAuth(req), parse(uuidParam, req.params).id)))
);

router.delete(
  '/job-titles/entries/:id',
  requireRole(...JOB_TITLE_EDITORS),
  route(async (req, res) => {
    await deleteJobTitleEntry(getAuth(req), parse(uuidParam, req.params).id);
    res.status(204).end();
  })
);

/* Section matrix */

router.get(
  '/sections',
  route(async (req, res) => {
    const q = parse(sectionMatrixQuery, req.query);
    const { rows, count } = await listSectionMatrix(getAuth(req), q);
    return paged(res, rows, count, q);
  })
);

router.get(
  '/sections/:id',
  route(async (req, res) => ok(res, await getSectionMatrix(getAuth(req), parse(uuidParam, req.params).id)))
);

router.delete(
  '/sections/entries/:id',
  requireRole(...SECTION_EDITORS),
  route(async (req, res) => {
    await deleteSectionEntry(getAuth(req), parse(uuidParam, req.params).id);
    res.status(204).end();
  })
);

export default defineModule({ path: '/matrix', router });
