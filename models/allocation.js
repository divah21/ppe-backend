const { DataTypes } = require('sequelize');
const { sequelize } = require('../database/db');

const Allocation = sequelize.define('Allocation', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  quantity: {
    type: DataTypes.INTEGER,
    allowNull: false,
    validate: {
      min: 1
    }
  },
  size: {
    type: DataTypes.STRING(50),
    allowNull: true
  },
  unitCost: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: true
  },
  totalCost: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: true
  },
  issueDate: {
    type: DataTypes.DATE,
    allowNull: false,
    defaultValue: DataTypes.NOW
  },
  nextRenewalDate: {
    type: DataTypes.DATE,
    allowNull: true
  },
  expiryDate: {
    type: DataTypes.DATE,
    allowNull: true
  },
  allocationType: {
    type: DataTypes.ENUM('annual', 'replacement', 'emergency', 'new-employee'),
    defaultValue: 'replacement'
  },
  status: {
    type: DataTypes.ENUM('active', 'expired', 'replaced', 'returned', 'not-required', 'closed-on-exit'),
    defaultValue: 'active'
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  replacementFrequency: {
    type: DataTypes.INTEGER,
    allowNull: true,
    comment: 'Replacement frequency in months'
  },
  visitorId: {
    type: DataTypes.UUID,
    allowNull: true,
    field: 'visitor_id'
  },
  // Set when issued from a department store rather than Main Stores
  departmentStockId: {
    type: DataTypes.UUID,
    allowNull: true,
    field: 'department_stock_id'
  },
  // Set when Stores issued another item or size than the one requested
  substitutionReason: {
    type: DataTypes.STRING(30),
    allowNull: true,
    field: 'substitution_reason'
  },
  requestedPpeItemId: {
    type: DataTypes.UUID,
    allowNull: true,
    field: 'requested_ppe_item_id'
  },
  requestedSize: {
    type: DataTypes.STRING(50),
    allowNull: true,
    field: 'requested_size'
  },
  failureReportId: {
    type: DataTypes.UUID,
    allowNull: true,
    field: 'failure_report_id',
    comment: 'The failure report this allocation replaced'
  },
  requestItemId: {
    type: DataTypes.UUID,
    allowNull: true,
    comment: 'Optional link back to the originating RequestItem'
  },
  stockId: {
    type: DataTypes.UUID,
    allowNull: true,
    comment: 'Reference to the specific stock item allocated'
  }
}, {
  tableName: 'allocations',
  timestamps: true
});

module.exports = Allocation;
