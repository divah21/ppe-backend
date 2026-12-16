const { Request } = require('../models');
const { OWN_REFUSAL, isOwnRequest } = require('../src/modules/requests/workflow');

/** Refuses to let anyone approve, reject or issue a request for their own employee record (same rule as v2). */
const refuseOwnRequest = async (req, res, next) => {
  try {
    const id = req.params.id ?? req.params.requestId;
    if (!req.user?.employeeId || !id) return next();
    const request = await Request.findByPk(id, { attributes: ['id', 'employeeId'] });
    if (request && isOwnRequest({ employeeId: req.user.employeeId }, request.employeeId)) {
      return res.status(403).json({ success: false, message: OWN_REFUSAL });
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

module.exports = { refuseOwnRequest };
