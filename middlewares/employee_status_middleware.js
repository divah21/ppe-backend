const { Allocation, Employee, FailureReport, Request } = require('../models');

const LOADERS = {
  request: (req) => Request.findByPk(req.params.id ?? req.params.requestId, { attributes: ['employeeId'] }),
  allocation: (req) => Allocation.findByPk(req.params.id, { attributes: ['employeeId'] }),
  failure: (req) => FailureReport.findByPk(req.params.id, { attributes: ['employeeId'] }),
};

/** Refuses to issue, renew or replace PPE for an employee who left or is suspended (same rule as v2). */
const refuseInactiveEmployee = (kind) => async (req, res, next) => {
  try {
    const row = await LOADERS[kind](req);
    if (!row?.employeeId) return next();
    const employee = await Employee.findByPk(row.employeeId, { attributes: ['isActive'] });
    if (employee?.isActive === false) {
      return res.status(409).json({ success: false, message: 'This employee has left or is suspended, so nothing is issued or renewed for them' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

/** Department requests fill a department store, which only v2 knows; v1 would issue them to nobody. */
const refuseDepartmentRequest = async (req, res, next) => {
  try {
    const request = await Request.findByPk(req.params.id ?? req.params.requestId, { attributes: ['kind'] });
    if (request?.kind === 'DEPARTMENT') {
      return res.status(409).json({ success: false, message: 'Send department requests to the department store from the new Requests screen' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

module.exports = { refuseInactiveEmployee, refuseDepartmentRequest };
