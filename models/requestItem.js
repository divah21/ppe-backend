const { DataTypes } = require('sequelize');
const { sequelize } = require('../database/db');

const RequestItem = sequelize.define('RequestItem', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  quantity: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1,
    validate: {
      min: 1
    }
  },
  size: {
    type: DataTypes.STRING(50),
    allowNull: true
  },
  reason: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  // Stores marked the outstanding quantity as waiting for stock
  backOrdered: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
    field: 'back_ordered'
  },
  backOrderNote: {
    type: DataTypes.STRING(500),
    allowNull: true,
    field: 'back_order_note'
  },
  approvedQuantity: {
    type: DataTypes.INTEGER,
    allowNull: true
  }
}, {
  tableName: 'request_items',
  timestamps: true
});

module.exports = RequestItem;
