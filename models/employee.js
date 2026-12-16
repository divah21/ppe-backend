const { DataTypes } = require('sequelize');
const { sequelize } = require('../database/db');

const Employee = sequelize.define('Employee', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  worksNumber: {
    type: DataTypes.STRING(50),
    allowNull: false,
    unique: true
  },
  employeeId: {
    type: DataTypes.STRING(50),
    allowNull: true
  },
  firstName: {
    type: DataTypes.STRING(100),
    allowNull: false
  },
  lastName: {
    type: DataTypes.STRING(100),
    allowNull: false
  },
  email: {
    type: DataTypes.STRING(255),
    allowNull: true,
    validate: {
      isEmail: true
    }
  },
  phoneNumber: {
    type: DataTypes.STRING(20),
    allowNull: true
  },
  sectionId: {
    type: DataTypes.UUID,
    allowNull: false
  },
  costCenterId: {
    type: DataTypes.UUID,
    allowNull: true,
    comment: 'Cost center for budget tracking'
  },
  jobTitleId: {
    type: DataTypes.UUID,
    allowNull: true,
    comment: 'Reference to JobTitle entity'
  },
  jobTitle: {
    type: DataTypes.STRING(100),
    allowNull: true,
    comment: 'Legacy field - use jobTitleId instead'
  },
  jobType: {
    type: DataTypes.STRING(100),
    allowNull: true,
    comment: 'NEC or Salaried'
  },
  gender: {
    type: DataTypes.STRING(20),
    allowNull: true,
    validate: {
      isIn: [['MALE', 'FEMALE', 'OTHER']]
    }
  },
  contractType: {
    type: DataTypes.STRING(50),
    allowNull: true,
    comment: 'e.g., PERMANENT, TERMINATED, CONTRACT'
  },
  dateOfBirth: {
    type: DataTypes.DATE,
    allowNull: true
  },
  dateJoined: {
    type: DataTypes.DATE,
    allowNull: true
  },
  isActive: {
    type: DataTypes.BOOLEAN,
    defaultValue: true
  },
  // ACTIVE | SUSPENDED | EXITED; isActive stays in step for older queries
  employmentStatus: {
    type: DataTypes.STRING(20),
    allowNull: false,
    defaultValue: 'ACTIVE'
  },
  exitDate: {
    type: DataTypes.DATEONLY,
    allowNull: true
  },
  exitReason: {
    type: DataTypes.STRING(30),
    allowNull: true
  },
  exitNote: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  exitedById: {
    type: DataTypes.UUID,
    allowNull: true
  }
}, {
  tableName: 'employees',
  timestamps: true,
  underscored: false
});

/*
 * v1 routes change isActive alone. Keep employmentStatus in step: reactivating clears an exit,
 * deactivating suspends, and a TERMINATED contract means the person left. Code that sets
 * employmentStatus itself (v2) is left alone.
 */
const syncEmploymentStatus = (e) => {
  if (e.changed('employmentStatus')) return;
  if (e.isNewRecord ? e.isActive === false : e.changed('isActive')) {
    if (e.isActive) {
      Object.assign(e, { employmentStatus: 'ACTIVE', exitDate: null, exitReason: null, exitNote: null, exitedById: null });
    } else if (String(e.contractType ?? '').toUpperCase() === 'TERMINATED') {
      Object.assign(e, { employmentStatus: 'EXITED', exitReason: 'contract-ended', exitDate: e.exitDate ?? new Date() });
    } else {
      e.employmentStatus = 'SUSPENDED';
    }
  }
};
Employee.addHook('beforeSave', syncEmploymentStatus);
Employee.addHook('beforeBulkCreate', (rows) => rows.forEach(syncEmploymentStatus));

// Virtual field for full name
Employee.prototype.getFullName = function() {
  return `${this.firstName} ${this.lastName}`;
};

module.exports = Employee;
