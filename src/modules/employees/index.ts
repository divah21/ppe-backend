import { Router } from 'express';
import { audit, skipAudit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { forbidden } from '../../core/errors';
import { ok, paged, parse, route, uuidParam } from '../../core/http';
import { defineModule } from '../../core/module';
import { localDay } from '../../core/dates';
import { sheetPdf } from '../../core/pdf';
import { generatedBy } from '../reports/service';
import { streamWorkbook } from '../reports/xlsx';
import { importEmployees } from './import';
import { employeeTranscript } from './transcript';
import { transcriptSheet } from './transcript-sheet';
import { EDITOR_ROLES, isOwnRecord } from './policy';
import { MOVE_ASKERS, acceptMove, askToMove, cancelMove, declineMove, listMoves, moveTargets } from './moves';
import { moveBody, moveDecisionBody, moveListQuery, exitBody, transcriptQuery, employeeBody, employeeListQuery, employeeOptionsQuery, employeeSummaryQuery, employeeUpdateBody, importBody, transferQuery } from './schemas';
import {
  createEmployee,
  employeeJobTypes,
  employeeLookups,
  employeeSummary,
  employeeOptions,
  getEmployee,
  listEmployees,
  previewTransfer,
  setEmployeeActive,
  updateEmployee,
  exitEmployee,
} from './service';
import { models } from '../../core/db';
import { notifyNextApprovers } from '../requests/notify';

const router = Router();
router.use(authenticate);

router.get(
  '/',
  route(async (req, res) => {
    const q = parse(employeeListQuery, req.query);
    const { rows, count } = await listEmployees(getAuth(req), q);
    return paged(res, rows, count, q);
  })
);

router.get(
  '/options',
  route(async (req, res) => ok(res, await employeeOptions(getAuth(req), parse(employeeOptionsQuery, req.query))))
);

router.get(
  '/lookups',
  route(async (req, res) => ok(res, await employeeLookups(getAuth(req))))
);

router.post(
  '/import',
  requireRole(ROLES.ADMIN),
  route(async (req, res) => {
    const { rows, ...options } = parse(importBody, req.body);
    const result = await importEmployees(rows, options, getAuth(req).userId);
    if (options.dryRun) skipAudit(req);
    else await audit(req, 'BULK_IMPORT', 'Employee', null, { created: result.created, updated: result.updated, skipped: result.skipped });
    return ok(res, result);
  })
);

router.get(
  '/summary',
  route(async (req, res) => ok(res, await employeeSummary(getAuth(req), parse(employeeSummaryQuery, req.query))))
);

router.get(
  '/job-types',
  route(async (req, res) => ok(res, await employeeJobTypes(getAuth(req))))
);

router.get(
  '/moves',
  route(async (req, res) => ok(res, await listMoves(getAuth(req), parse(moveListQuery, req.query))))
);

router.get(
  '/move-targets',
  requireRole(...MOVE_ASKERS),
  route(async (req, res) => ok(res, await moveTargets(getAuth(req))))
);

router.post(
  '/moves/:id/accept',
  requireRole(ROLES.HOD),
  route(async (req, res) => {
    const result = await acceptMove(getAuth(req), parse(uuidParam, req.params).id, parse(moveDecisionBody, req.body));
    await audit(req, 'TRANSFER', 'Employee', result.move.employee.id, { moveId: result.move.id, ...result.transfer });
    return ok(res, result.move);
  })
);

router.post(
  '/moves/:id/decline',
  requireRole(ROLES.HOD),
  route(async (req, res) => {
    const move = await declineMove(getAuth(req), parse(uuidParam, req.params).id, parse(moveDecisionBody, req.body));
    await audit(req, 'MOVE_DECLINED', 'Employee', move.employee.id, { moveId: move.id, note: move.decisionNote });
    return ok(res, move);
  })
);

router.post(
  '/moves/:id/cancel',
  route(async (req, res) => {
    const move = await cancelMove(getAuth(req), parse(uuidParam, req.params).id);
    await audit(req, 'MOVE_CANCELLED', 'Employee', move.employee.id, { moveId: move.id });
    return ok(res, move);
  })
);

router.post(
  '/:id/moves',
  requireRole(...MOVE_ASKERS),
  route(async (req, res) => {
    const move = await askToMove(getAuth(req), parse(uuidParam, req.params).id, parse(moveBody, req.body));
    await audit(req, 'MOVE_REQUESTED', 'Employee', move.employee.id, { moveId: move.id, toSection: move.to.section });
    return ok(res, move, 201);
  })
);

router.get(
  '/:id/transfer-preview',
  requireRole(...EDITOR_ROLES),
  route(async (req, res) =>
    ok(res, await previewTransfer(getAuth(req), parse(uuidParam, req.params).id, parse(transferQuery, req.query)))
  )
);

router.get(
  '/:id',
  route(async (req, res) => ok(res, await getEmployee(getAuth(req), parse(uuidParam, req.params).id)))
);

router.post(
  '/',
  requireRole(...EDITOR_ROLES),
  route(async (req, res) => ok(res, await createEmployee(getAuth(req), parse(employeeBody, req.body)), 201))
);

router.put(
  '/:id',
  requireRole(...EDITOR_ROLES),
  route(async (req, res) => {
    const input = parse(employeeUpdateBody, req.body);
    const { employee, transfer } = await updateEmployee(getAuth(req), parse(uuidParam, req.params).id, input);
    // Replaces the generic UPDATE entry, so it carries the submitted fields too
    if (transfer) await audit(req, 'TRANSFER', 'Employee', employee.id, { ...transfer, changes: input });
    if (transfer?.requestId) {
      await audit(req, 'REQUEST_CREATED', 'Request', transfer.requestId);
      const raised = await models.Request.findByPk(transfer.requestId, { attributes: ['status'] });
      if (raised) notifyNextApprovers(transfer.requestId, raised.status as string, getAuth(req).userId);
    }
    return ok(res, { ...employee, transfer });
  })
);

router.post(
  '/:id/deactivate',
  requireRole(...EDITOR_ROLES),
  route(async (req, res) => {
    const { id } = parse(uuidParam, req.params);
    if (isOwnRecord(getAuth(req), id)) throw forbidden('You cannot deactivate your own employee record');
    const { employee, changed } = await setEmployeeActive(getAuth(req), id, false);
    if (changed) await audit(req, 'DEACTIVATE', 'Employee', employee.id);
    else skipAudit(req);
    return ok(res, employee);
  })
);

router.get(
  '/:id/transcript',
  route(async (req, res) => {
    const auth = getAuth(req);
    const { format } = parse(transcriptQuery, req.query);
    const transcript = await employeeTranscript(auth, parse(uuidParam, req.params).id);
    if (format === 'json') return ok(res, transcript);
    await audit(req, 'REPORT_EXPORT', 'Report', null, { report: 'ppe-transcript', employeeId: transcript.employee.id, format });
    const sheet = transcriptSheet(transcript);
    const name = `ppe-transcript_${transcript.employee.worksNumber}_${localDay(new Date())}`;
    if (format === 'xlsx') return streamWorkbook(res, `${name}.xlsx`, generatedBy(auth), [sheet]);
    const pdf = await sheetPdf(sheet, generatedBy(auth));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
    return res.send(pdf);
  })
);

router.post(
  '/:id/exit',
  requireRole(...EDITOR_ROLES),
  route(async (req, res) => {
    const input = parse(exitBody, req.body);
    const { id } = parse(uuidParam, req.params);
    if (isOwnRecord(getAuth(req), id)) throw forbidden('You cannot record your own exit');
    const result = await exitEmployee(getAuth(req), id, input);
    await audit(req, 'EMPLOYEE_EXIT', 'Employee', result.employee.id, {
      ...input,
      cancelledRequests: result.cancelledRequests,
      closedAllocations: result.closedAllocations,
    });
    return ok(res, result);
  })
);

router.post(
  '/:id/activate',
  requireRole(ROLES.ADMIN),
  route(async (req, res) => {
    const { employee, changed, rehired } = await setEmployeeActive(getAuth(req), parse(uuidParam, req.params).id, true);
    // A rehire is its own event in the transcript; lifting a suspension is not
    if (changed) await audit(req, rehired ? 'EMPLOYEE_REHIRE' : 'ACTIVATE', 'Employee', employee.id);
    else skipAudit(req);
    return ok(res, employee);
  })
);

export default defineModule({ path: '/employees', router });
