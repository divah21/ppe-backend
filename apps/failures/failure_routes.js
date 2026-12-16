const express = require('express');
const router = express.Router();
const { FailureReport, Employee, PPEItem, Allocation, Section, Department, Stock, JobTitle } = require('../../models');
const { authenticate } = require('../../middlewares/auth_middleware');
const { ownedByEmployeeInScope } = require('../../middlewares/scope_middleware');
const { requireRole } = require('../../middlewares/role_middleware');
const { auditLog } = require('../../middlewares/audit_middleware');
const { sequelize } = require('../../database/db');
const { deductStock } = require('../../helpers/stock_helper');
const { refuseInactiveEmployee } = require('../../middlewares/employee_status_middleware');
const { body, param } = require('express-validator');
const { validate } = require('../../middlewares/validation_middleware');
const { Op } = require('sequelize');

/**
 * @route   GET /api/v1/failures
 * @desc    Get all failure reports
 * @access  Private (Section Rep, HOD, Dept Rep, Stores, SHEQ, Admin)
 */
router.get('/', authenticate, requireRole('section-rep', 'hod', 'department-rep', 'stores', 'sheq', 'admin'), async (req, res, next) => {
  try {
    const {
      status,
      severity,
      employeeId,
      ppeItemId,
      environment,
      brand,
      fromDate,
      toDate,
      page = 1,
      limit = 50
    } = req.query;

    const where = {};
    if (status) where.status = status;
    if (severity) where.severity = severity;
    if (employeeId) where.employeeId = employeeId;
    if (ppeItemId) where.ppeItemId = ppeItemId;
    if (environment) where.observedAt = environment;
    if (fromDate) where.reportedDate = { $gte: new Date(fromDate) };
    if (toDate) {
      where.reportedDate = {
        ...where.reportedDate,
        $lte: new Date(toDate)
      };
    }

    const offset = (page - 1) * limit;

    const { count, rows: reports } = await FailureReport.findAndCountAll({
      where: { [Op.and]: [where, ownedByEmployeeInScope(req)] },
      include: [
        {
          model: Employee,
          as: 'employee',
          attributes: ['id', 'firstName', 'lastName', 'worksNumber', 'jobTitle', 'sectionId', 'jobTitleId'],
          include: [
            {
              model: Section,
              as: 'section',
              include: [{ model: Department, as: 'department' }]
            },
            {
              model: JobTitle,
              as: 'jobTitleRef',
              attributes: ['id', 'name', 'code']
            }
          ]
        },
        {
          model: PPEItem,
          as: 'ppeItem',
          attributes: ['id', 'name', 'itemCode', 'category', 'supplier', 'productName']
        },
        {
          model: Allocation,
          as: 'allocation',
          attributes: ['id', 'issueDate']
        }
      ],
      limit: parseInt(limit),
      offset,
      order: [['reportedDate', 'DESC']]
    });

    res.json({
      success: true,
      data: reports,
      pagination: {
        total: count,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(count / limit)
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * @route   GET /api/v1/failures/:id
 * @desc    Get failure report by ID
 * @access  Private
 */
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const report = await FailureReport.findOne({
      where: { [Op.and]: [{ id: req.params.id }, ownedByEmployeeInScope(req)] },
      include: [
        {
          model: Employee,
          as: 'employee',
          include: [
            {
              model: Section,
              as: 'section',
              include: [{ model: Department, as: 'department' }]
            },
            {
              model: JobTitle,
              as: 'jobTitleRef',
              attributes: ['id', 'name', 'code']
            }
          ]
        },
        {
          model: PPEItem,
          as: 'ppeItem'
        },
        {
          model: Allocation,
          as: 'allocation'
        }
      ]
    });

    if (!report) {
      return res.status(404).json({
        success: false,
        message: 'Failure report not found'
      });
    }

    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    next(error);
  }
});

/**
 * @route   POST /api/v1/failures
 * @desc    Create failure report
 * @access  Private
 */
router.post(
  '/',
  authenticate,
  [
    body('description').trim().notEmpty().withMessage('Description is required'),
    body('failureType').isIn(['damage', 'defect', 'lost', 'wear']).withMessage('Invalid failure type'),
    body('severity').isIn(['low', 'medium', 'high', 'critical']).withMessage('Invalid severity'),
    body('employeeId').isUUID().withMessage('Invalid employee ID'),
    body('ppeItemId').isUUID().withMessage('Invalid PPE item ID'),
    body('stockId').optional().isUUID().withMessage('Invalid stock ID'),
    body('allocationId').optional().isUUID().withMessage('Invalid allocation ID'),
    body('observedAt').optional().trim(),
    body('brand').optional().trim(),
    body('failureDate').optional().isISO8601().withMessage('Invalid failure date'),
    body('remarks').optional().trim()
  ],
  validate,
  auditLog('CREATE', 'FailureReport'),
  async (req, res, next) => {
    try {
      const { description, failureType, severity, employeeId, ppeItemId, stockId, allocationId, observedAt, brand, failureDate, remarks } = req.body;

      // Verify employee exists
      const employee = await Employee.findByPk(employeeId);
      if (!employee) {
        return res.status(404).json({
          success: false,
          message: 'Employee not found'
        });
      }

      // Verify PPE item exists
      const ppeItem = await PPEItem.findByPk(ppeItemId);
      if (!ppeItem) {
        return res.status(404).json({
          success: false,
          message: 'PPE item not found'
        });
      }

      // If stockId is provided, verify it exists
      let validStockId = stockId;
      if (stockId) {
        const stock = await Stock.findByPk(stockId);
        if (!stock) {
          // Stock ID provided but doesn't exist, try to find a matching stock
          validStockId = null;
        }
      }

      // If no valid stockId, try to find a matching stock item for this PPE
      if (!validStockId) {
        const matchingStock = await Stock.findOne({
          where: {
            ppeItemId: ppeItemId,
            quantity: { [Op.gt]: 0 }
          },
          order: [['createdAt', 'DESC']]
        });

        if (matchingStock) {
          validStockId = matchingStock.id;
        }
      }

      const report = await FailureReport.create({
        description,
        failureType,
        severity,
        employeeId,
        ppeItemId,
        stockId: validStockId,
        allocationId,
        observedAt,
        brand,
        failureDate: failureDate || new Date(),
        remarks,
        reportedDate: new Date(),
        status: 'pending-sheq-review'
      });

      const createdReport = await FailureReport.findByPk(report.id, {
        include: [
          { model: Employee, as: 'employee' },
          { model: PPEItem, as: 'ppeItem' }
        ]
      });

      res.status(201).json({
        success: true,
        message: 'Failure report created successfully. Item will be processed by stores for replacement.',
        data: createdReport
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @route   PUT /api/v1/failures/:id
 * @desc    Update failure report
 * @access  Private (Stores, SHEQ, Admin)
 */
router.put(
  '/:id',
  authenticate,
  requireRole('stores', 'sheq', 'admin'),
  [
    param('id').isUUID().withMessage('Invalid failure report ID'),
    body('status').optional().isIn(['reported', 'under-review', 'resolved', 'closed']).withMessage('Invalid status'),
    body('reviewedBySHEQ').optional().isBoolean(),
    body('sheqDecision').optional().trim(),
    body('actionTaken').optional().trim()
  ],
  validate,
  auditLog('UPDATE', 'FailureReport'),
  async (req, res, next) => {
    try {
      const report = await FailureReport.findByPk(req.params.id);

      if (!report) {
        return res.status(404).json({
          success: false,
          message: 'Failure report not found'
        });
      }

      // If SHEQ is reviewing, set review date
      if (req.body.reviewedBySHEQ === true && !report.sheqReviewDate) {
        req.body.sheqReviewDate = new Date();
      }

      await report.update(req.body);

      const updatedReport = await FailureReport.findByPk(report.id, {
        include: [
          { model: Employee, as: 'employee' },
          { model: PPEItem, as: 'ppeItem' }
        ]
      });

      res.json({
        success: true,
        message: 'Failure report updated successfully',
        data: updatedReport
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @route   PATCH /api/v1/failures/:id
 * @desc    Partially update failure report (for SHEQ review, status updates)
 * @access  Private (Stores, SHEQ, Admin)
 */
router.patch(
  '/:id',
  authenticate,
  requireRole('stores', 'sheq', 'admin'),
  [
    param('id').isUUID().withMessage('Invalid failure report ID'),
    body('status').optional().isIn(['pending-sheq-review', 'sheq-approved', 'stores-processing', 'resolved', 'replaced']).withMessage('Invalid status'),
    body('reviewedBySHEQ').optional().isBoolean(),
    body('sheqDecision').optional().trim(),
    body('sheqReviewDate').optional().isISO8601(),
    body('actionTaken').optional().trim()
  ],
  validate,
  auditLog('UPDATE', 'FailureReport'),
  async (req, res, next) => {
    try {
      const report = await FailureReport.findByPk(req.params.id);

      if (!report) {
        return res.status(404).json({
          success: false,
          message: 'Failure report not found'
        });
      }

      await report.update(req.body);

      const updatedReport = await FailureReport.findByPk(report.id, {
        include: [
          {
            model: Employee,
            as: 'employee',
            include: [
              {
                model: Section,
                as: 'section',
                include: [{ model: Department, as: 'department' }]
              },
              {
                model: JobTitle,
                as: 'jobTitleRef',
                attributes: ['id', 'name', 'code']
              }
            ]
          },
          { model: PPEItem, as: 'ppeItem' },
          { model: Allocation, as: 'allocation' }
        ]
      });

      res.json({
        success: true,
        message: 'Failure report updated successfully',
        data: updatedReport
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @route   POST /api/v1/failures/:id/process
 * @desc    Process failure report - deduct stock and prepare for replacement
 * @access  Private (Stores, Admin)
 */
router.post(
  '/:id/process',
  authenticate,
  requireRole('stores', 'admin'),
  [
    param('id').isUUID().withMessage('Invalid failure report ID'),
    body('replacementStockId').optional().isUUID().withMessage('Invalid replacement stock ID'),
    body('actionTaken').optional().trim()
  ],
  validate,
  auditLog('UPDATE', 'FailureReport'),
  async (req, res, next) => {
    try {
      const { replacementStockId, actionTaken } = req.body;

      const outcome = await sequelize.transaction(async (transaction) => {
        const report = await FailureReport.findByPk(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });

        if (!report) {
          return { status: 404, message: 'Failure report not found' };
        }
        if (report.status === 'replaced') {
          return { status: 400, message: 'This failure has already been processed and replaced' };
        }

        let stockDeducted = false;
        if (report.stockId) {
          stockDeducted = (await deductStock(report.stockId, 1, { transaction, movement: { reason: 'Failure replacement', failureId: report.id } })) !== null;
        }

        if (report.allocationId) {
          const allocation = await Allocation.findByPk(report.allocationId, { transaction });
          if (allocation) {
            await allocation.update({
              status: 'replaced',
              notes: (allocation.notes || '') + `\nReplaced due to ${report.failureType} (Failure Report #${report.id.substring(0, 8)})`
            }, { transaction });
          }
        }

        await report.update({
          status: replacementStockId ? 'replaced' : 'investigating',
          actionTaken: actionTaken || `Stock deducted. ${replacementStockId ? 'Replacement allocated.' : 'Awaiting replacement allocation.'}`,
          replacementStockId
        }, { transaction });

        return { report, stockDeducted };
      });

      if (outcome.status) {
        return res.status(outcome.status).json({ success: false, message: outcome.message });
      }
      const { report, stockDeducted } = outcome;

      const updatedReport = await FailureReport.findByPk(report.id, {
        include: [
          { model: Employee, as: 'employee' },
          { model: PPEItem, as: 'ppeItem' },
          { model: Allocation, as: 'allocation' }
        ]
      });

      res.json({
        success: true,
        message: replacementStockId 
          ? 'Failure processed, stock deducted, and replacement allocated'
          : 'Failure processed and stock deducted. Ready for replacement allocation.',
        data: updatedReport,
        stockDeducted
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @route   DELETE /api/v1/failures/:id
 * @desc    Delete failure report
 * @access  Private (Admin only)
 */
router.delete(
  '/:id',
  authenticate,
  requireRole('admin'),
  [param('id').isUUID().withMessage('Invalid failure report ID')],
  validate,
  auditLog('DELETE', 'FailureReport'),
  async (req, res, next) => {
    try {
      const report = await FailureReport.findByPk(req.params.id);

      if (!report) {
        return res.status(404).json({
          success: false,
          message: 'Failure report not found'
        });
      }

      await report.destroy();

      res.json({
        success: true,
        message: 'Failure report deleted successfully'
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @route   GET /api/v1/failures/analytics/premature-failures
 * @desc    Get premature failure analytics with predictions
 * @access  Private (Stores, SHEQ, Admin)
 */
router.get('/analytics/premature-failures', authenticate, requireRole('stores', 'sheq', 'admin'), async (req, res, next) => {
  try {
    const { fromDate, toDate, departmentId, sectionId } = req.query;
    const { Sequelize } = require('sequelize');

    // Date range (default: last 12 months)
    const endDate = toDate ? new Date(toDate) : new Date();
    const startDate = fromDate ? new Date(fromDate) : new Date(endDate.getTime() - (365 * 24 * 60 * 60 * 1000));

    // Build WHERE clause
    const where = {
      reportedDate: {
        [Sequelize.Op.gte]: startDate,
        [Sequelize.Op.lte]: endDate
      }
    };

    // Fetch all failure reports with related data
    const failures = await FailureReport.findAll({
      where,
      include: [
        {
          model: PPEItem,
          as: 'ppeItem',
          attributes: ['id', 'name', 'itemCode', 'category', 'replacementFrequency']
        },
        {
          model: Allocation,
          as: 'allocation',
          attributes: ['id', 'issueDate', 'expiryDate']
        },
        {
          model: Employee,
          as: 'employee',
          attributes: ['id', 'firstName', 'lastName', 'sectionId'],
          include: [{
            model: Section,
            as: 'section',
            attributes: ['id', 'name', 'departmentId'],
            include: [{ model: Department, as: 'department', attributes: ['id', 'name'] }]
          }]
        }
      ]
    });

    // Filter by department/section if provided
    const filteredFailures = failures.filter(f => {
      if (departmentId && f.employee?.section?.departmentId !== departmentId) return false;
      if (sectionId && f.employee?.sectionId !== sectionId) return false;
      return true;
    });

    // Analytics by PPE Item
    const itemAnalytics = {};
    const prematureThreshold = 0.7; // Items failing before 70% of expected lifetime

    for (const failure of filteredFailures) {
      const itemId = failure.ppeItemId;
      const itemName = failure.ppeItem?.name || 'Unknown';
      const category = failure.ppeItem?.category || 'Unknown';
      const expectedLifeMonths = failure.ppeItem?.replacementFrequency || 12;

      if (!itemAnalytics[itemId]) {
        itemAnalytics[itemId] = {
          ppeItemId: itemId,
          ppeItemName: itemName,
          ppeItemCode: failure.ppeItem?.itemCode,
          category,
          expectedLifeMonths,
          totalFailures: 0,
          prematureFailures: 0,
          damageCount: 0,
          defectCount: 0,
          lostCount: 0,
          wearCount: 0,
          severityCritical: 0,
          severityHigh: 0,
          severityMedium: 0,
          severityLow: 0,
          avgDaysToFailure: 0,
          totalDaysUsed: 0,
          failuresByMonth: {},
          prematureRate: 0,
          failureRate: 0,
          predictedFailures: 0
        };
      }

      const item = itemAnalytics[itemId];
      item.totalFailures++;

      // Failure type counts
      if (failure.failureType === 'damage') item.damageCount++;
      if (failure.failureType === 'defect') item.defectCount++;
      if (failure.failureType === 'lost') item.lostCount++;
      if (failure.failureType === 'wear') item.wearCount++;

      // Severity counts
      if (failure.severity === 'critical') item.severityCritical++;
      if (failure.severity === 'high') item.severityHigh++;
      if (failure.severity === 'medium') item.severityMedium++;
      if (failure.severity === 'low') item.severityLow++;

      // Calculate if premature
      if (failure.allocation?.issueDate && failure.failureDate) {
        const issueDate = new Date(failure.allocation.issueDate);
        const failDate = new Date(failure.failureDate);
        const daysUsed = Math.floor((failDate - issueDate) / (1000 * 60 * 60 * 24));
        const expectedDays = expectedLifeMonths * 30;
        
        item.totalDaysUsed += daysUsed;

        if (daysUsed < (expectedDays * prematureThreshold)) {
          item.prematureFailures++;
        }
      }

      // Monthly trend
      const month = new Date(failure.reportedDate).toISOString().slice(0, 7); // YYYY-MM
      item.failuresByMonth[month] = (item.failuresByMonth[month] || 0) + 1;
    }

    // Calculate rates and predictions
    const analyticsArray = Object.values(itemAnalytics).map(item => {
      item.avgDaysToFailure = item.totalFailures > 0 ? Math.round(item.totalDaysUsed / item.totalFailures) : 0;
      item.prematureRate = item.totalFailures > 0 ? (item.prematureFailures / item.totalFailures * 100) : 0;
      
      // Simple linear prediction for next 3 months based on trend
      const months = Object.keys(item.failuresByMonth).sort();
      if (months.length >= 3) {
        const recentMonths = months.slice(-3);
        const avgRecentFailures = recentMonths.reduce((sum, m) => sum + item.failuresByMonth[m], 0) / 3;
        item.predictedFailures = Math.round(avgRecentFailures * 3);
      }

      return item;
    });

    // Sort by premature failure rate
    analyticsArray.sort((a, b) => b.prematureRate - a.prematureRate);

    // Overall summary
    const summary = {
      totalFailures: filteredFailures.length,
      totalPrematureFailures: analyticsArray.reduce((sum, item) => sum + item.prematureFailures, 0),
      avgPrematureRate: analyticsArray.length > 0 
        ? analyticsArray.reduce((sum, item) => sum + item.prematureRate, 0) / analyticsArray.length 
        : 0,
      itemsWithHighFailureRate: analyticsArray.filter(item => item.prematureRate > 50).length,
      mostProblematicItems: analyticsArray.slice(0, 10),
      failuresByType: {
        damage: analyticsArray.reduce((sum, item) => sum + item.damageCount, 0),
        defect: analyticsArray.reduce((sum, item) => sum + item.defectCount, 0),
        lost: analyticsArray.reduce((sum, item) => sum + item.lostCount, 0),
        wear: analyticsArray.reduce((sum, item) => sum + item.wearCount, 0)
      },
      failuresBySeverity: {
        critical: analyticsArray.reduce((sum, item) => sum + item.severityCritical, 0),
        high: analyticsArray.reduce((sum, item) => sum + item.severityHigh, 0),
        medium: analyticsArray.reduce((sum, item) => sum + item.severityMedium, 0),
        low: analyticsArray.reduce((sum, item) => sum + item.severityLow, 0)
      }
    };

    res.json({
      success: true,
      data: {
        analytics: analyticsArray,
        summary,
        dateRange: { startDate, endDate }
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * @route   POST /api/v1/failures/:id/reallocate
 * @desc    Reallocate PPE due to failure - creates a new allocation record
 * @access  Private (Stores, Admin)
 */
router.post(
  '/:id/reallocate',
  authenticate,
  requireRole('stores', 'admin'),
  refuseInactiveEmployee('failure'),
  [
    param('id').isUUID().withMessage('Invalid failure report ID'),
    body('stockId').isUUID().withMessage('Stock ID is required for reallocation'),
    body('quantity').optional().isInt({ min: 1 }).withMessage('Quantity must be at least 1'),
    body('size').optional().trim(),
    body('notes').optional().trim()
  ],
  validate,
  auditLog('CREATE', 'Allocation'),
  async (req, res, next) => {
    try {
      const { Stock, PPEItem } = require('../../models');
      const { stockId, size, notes } = req.body;
      const quantity = Number(req.body.quantity || 1);

      // One transaction with the report row locked, so a retry or a concurrent
      // call cannot reallocate twice and a failure part-way leaves stock untouched.
      const outcome = await sequelize.transaction(async (transaction) => {
        const report = await FailureReport.findByPk(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });

        if (!report) {
          return { status: 404, message: 'Failure report not found' };
        }
        if (report.status === 'replaced') {
          return { status: 400, message: 'This failure has already been reallocated' };
        }
        if (report.status === 'pending-sheq-review') {
          return { status: 400, message: 'Failure report must be approved by SHEQ before reallocation' };
        }

        const stock = await Stock.findByPk(stockId, {
          include: [{ model: PPEItem, as: 'ppeItem' }],
          transaction
        });
        if (!stock) {
          return { status: 404, message: 'Stock item not found' };
        }

        const newStockQuantity = await deductStock(stock.id, quantity, { transaction, movement: { reason: 'Failure replacement', failureId: report.id } });
        if (newStockQuantity === null) {
          return { status: 400, message: `Insufficient stock. Available: ${stock.quantity}, Requested: ${quantity}` };
        }

        const unitCost = stock.unitCost || 0;
        const replacementFrequency = stock.ppeItem?.replacementFrequency || 12;
        const nextRenewalDate = new Date();
        nextRenewalDate.setMonth(nextRenewalDate.getMonth() + replacementFrequency);

        const allocation = await Allocation.create({
          employeeId: report.employeeId,
          ppeItemId: report.ppeItemId,
          stockId: stockId,
          quantity,
          size: size || stock.size,
          unitCost,
          totalCost: unitCost * quantity,
          issueDate: new Date(),
          nextRenewalDate,
          allocationType: 'replacement',
          status: 'active',
          replacementFrequency,
          failureReportId: report.id,
          notes: notes || `Replacement due to ${report.failureType} - Failure Report #${report.id.substring(0, 8)}`
        }, { transaction });

        if (report.allocationId) {
          const oldAllocation = await Allocation.findByPk(report.allocationId, { transaction });
          if (oldAllocation) {
            await oldAllocation.update({
              status: 'replaced',
              notes: (oldAllocation.notes || '') + `\nReplaced on ${new Date().toISOString().split('T')[0]} due to ${report.failureType}`
            }, { transaction });
          }
        }

        await report.update({
          status: 'replaced',
          replacementStockId: stockId,
          actionTaken: `Reallocated ${quantity} unit(s) from stock. New allocation created with ID: ${allocation.id.substring(0, 8)}`
        }, { transaction });

        return { report, allocation, newStockQuantity };
      });

      if (outcome.status) {
        return res.status(outcome.status).json({ success: false, message: outcome.message });
      }
      const { report, allocation, newStockQuantity } = outcome;

      // Fetch updated data
      const updatedReport = await FailureReport.findByPk(report.id, {
        include: [
          { model: Employee, as: 'employee' },
          { model: PPEItem, as: 'ppeItem' },
          { model: Allocation, as: 'allocation' }
        ]
      });

      const newAllocation = await Allocation.findByPk(allocation.id, {
        include: [
          { model: Employee, as: 'employee' },
          { model: PPEItem, as: 'ppeItem' },
          { model: Stock, as: 'stock' }
        ]
      });

      res.status(201).json({
        success: true,
        message: 'PPE reallocated successfully. New allocation created.',
        data: {
          failureReport: updatedReport,
          allocation: newAllocation,
          stockDeducted: quantity,
          newStockQuantity
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @route   GET /api/v1/failures/history
 * @desc    Get failure history (resolved/replaced failures)
 * @access  Private (Section Rep, HOD, Dept Rep, Stores, SHEQ, Admin)
 */
router.get('/history', authenticate, requireRole('section-rep', 'hod', 'department-rep', 'stores', 'sheq', 'admin'), async (req, res, next) => {
  try {
    const {
      employeeId,
      ppeItemId,
      departmentId,
      sectionId,
      fromDate,
      toDate,
      page = 1,
      limit = 50
    } = req.query;

    const where = {
      status: {
        [Op.in]: ['resolved', 'replaced']
      }
    };

    if (employeeId) where.employeeId = employeeId;
    if (ppeItemId) where.ppeItemId = ppeItemId;
    if (fromDate) {
      where.reportedDate = { [Op.gte]: new Date(fromDate) };
    }
    if (toDate) {
      where.reportedDate = {
        ...where.reportedDate,
        [Op.lte]: new Date(toDate)
      };
    }

    const offset = (page - 1) * limit;

    // Build employee include with section/department filtering
    const employeeInclude = {
      model: Employee,
      as: 'employee',
      attributes: ['id', 'firstName', 'lastName', 'worksNumber', 'jobTitle', 'sectionId', 'jobTitleId'],
      include: [
        {
          model: Section,
          as: 'section',
          include: [{ model: Department, as: 'department' }]
        },
        {
          model: JobTitle,
          as: 'jobTitleRef',
          attributes: ['id', 'name', 'code']
        }
      ]
    };

    // Add section/department filters
    if (sectionId) {
      employeeInclude.where = { sectionId };
    }
    if (departmentId && !sectionId) {
      employeeInclude.include[0].where = { departmentId };
      employeeInclude.include[0].required = true;
    }

    const { count, rows: reports } = await FailureReport.findAndCountAll({
      where: { [Op.and]: [where, ownedByEmployeeInScope(req)] },
      include: [
        employeeInclude,
        {
          model: PPEItem,
          as: 'ppeItem',
          attributes: ['id', 'name', 'itemCode', 'category', 'supplier', 'productName']
        },
        {
          model: Allocation,
          as: 'allocation',
          attributes: ['id', 'issueDate', 'quantity', 'size', 'unitCost', 'totalCost']
        },
        {
          model: Stock,
          as: 'replacementStock',
          attributes: ['id', 'batchNumber', 'size', 'unitCost']
        }
      ],
      limit: parseInt(limit),
      offset,
      order: [['updatedAt', 'DESC']]
    });

    // Get replacement allocations for each failure
    const reportsWithAllocations = await Promise.all(reports.map(async (report) => {
      const reportData = report.toJSON();
      
      // Find the replacement allocation created for this failure
      const replacementAllocation = await Allocation.findOne({
        where: {
          employeeId: report.employeeId,
          ppeItemId: report.ppeItemId,
          allocationType: 'replacement',
          notes: {
            [Op.like]: `%Failure Report #${report.id.substring(0, 8)}%`
          }
        },
        include: [
          { model: Stock, as: 'stock' }
        ],
        order: [['createdAt', 'DESC']]
      });

      return {
        ...reportData,
        replacementAllocation
      };
    }));

    res.json({
      success: true,
      data: reportsWithAllocations,
      pagination: {
        total: count,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(count / limit)
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * @route   GET /api/v1/failures/analytics/failure-trends
 * @desc    Get failure trends over time with predictions
 * @access  Private (Stores, SHEQ, Admin)
 */
router.get('/analytics/failure-trends', authenticate, requireRole('stores', 'sheq', 'admin'), async (req, res, next) => {
  try {
    const { Sequelize } = require('sequelize');
    const { months = 12 } = req.query;

    const endDate = new Date();
    const startDate = new Date(endDate.getTime() - (parseInt(months) * 30 * 24 * 60 * 60 * 1000));

    const failures = await FailureReport.findAll({
      where: {
        reportedDate: {
          [Sequelize.Op.gte]: startDate,
          [Sequelize.Op.lte]: endDate
        }
      },
      include: [
        { model: PPEItem, as: 'ppeItem', attributes: ['id', 'name', 'category'] }
      ],
      order: [['reportedDate', 'ASC']]
    });

    // Group by month
    const monthlyTrends = {};
    for (const failure of failures) {
      const month = new Date(failure.reportedDate).toISOString().slice(0, 7);
      
      if (!monthlyTrends[month]) {
        monthlyTrends[month] = {
          month,
          total: 0,
          damage: 0,
          defect: 0,
          lost: 0,
          wear: 0,
          critical: 0,
          high: 0,
          medium: 0,
          low: 0
        };
      }

      monthlyTrends[month].total++;
      monthlyTrends[month][failure.failureType]++;
      monthlyTrends[month][failure.severity]++;
    }

    const trendsArray = Object.values(monthlyTrends).sort((a, b) => a.month.localeCompare(b.month));

    // Calculate trend and predict next 3 months
    const predictions = [];
    if (trendsArray.length >= 3) {
      const recentTrends = trendsArray.slice(-3);
      const avgGrowth = recentTrends.length > 1
        ? (recentTrends[recentTrends.length - 1].total - recentTrends[0].total) / recentTrends.length
        : 0;

      for (let i = 1; i <= 3; i++) {
        const futureMonth = new Date(endDate.getTime() + (i * 30 * 24 * 60 * 60 * 1000));
        const monthStr = futureMonth.toISOString().slice(0, 7);
        const lastTotal = trendsArray[trendsArray.length - 1].total;
        
        predictions.push({
          month: monthStr,
          predictedTotal: Math.max(0, Math.round(lastTotal + (avgGrowth * i))),
          isPrediction: true
        });
      }
    }

    res.json({
      success: true,
      data: {
        trends: trendsArray,
        predictions,
        summary: {
          totalFailures: failures.length,
          avgMonthly: trendsArray.length > 0 ? Math.round(failures.length / trendsArray.length) : 0
        }
      }
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;

