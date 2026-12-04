/**
 * Scheduled Notifications Script
 * 
 * This script handles:
 * 1. Low Stock and Critical Stock Alerts - sent to Stores and Admin
 * 2. Upcoming PPE Renewal Reminders - sent to Employee, Section Rep, HOD, Admin, and Stores
 * 
 * Run this script via cron job:
 * - Daily at 7:00 AM: node scripts/scheduled_notifications.js
 * 
 * Cron expression: 0 7 * * *
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const { Op, literal } = require('sequelize');
const { sequelize } = require('../database/db');

// Import models
const {
  User,
  Role,
  Employee,
  Section,
  Department,
  PPEItem,
  Stock,
  Allocation
} = require('../models');

// Import email helper
const {
  sendEmail: sendHelperEmail,
  getEmailTemplate,
  createActionButton,
  createTable,
  paragraph,
  heading,
  escapeHtml,
  FRONTEND_URL,
  DEFAULT_FROM,
} = require('../helpers/email_helper');

// Configuration
const RENEWAL_WARNING_DAYS = 10; // Send reminders for renewals due in 10 days or less
const CRITICAL_STOCK_THRESHOLD = 0.3; // 30% of min level = critical

/** The shared sender, with a console line for the cron log. */
const sendEmail = async (mailOptions, emailType) => {
  const result = await sendHelperEmail(mailOptions, emailType);
  if (result.success) console.log(`${emailType} email sent to: ${mailOptions.to}`);
  else console.error(`Failed to send ${emailType} email to ${mailOptions.to}:`, result.error);
  return result;
};

/**
 * Get users by role name
 */
const getUsersByRole = async (roleName) => {
  try {
    const users = await User.findAll({
      where: { isActive: true },
      include: [
        {
          model: Role,
          as: 'role',
          where: { name: roleName }
        },
        {
          model: Employee,
          as: 'employee',
          attributes: ['id', 'firstName', 'lastName', 'email']
        }
      ]
    });
    return users;
  } catch (error) {
    console.error(`Error fetching ${roleName} users:`, error.message);
    return [];
  }
};

/**
 * Get Section Rep for a section
 */
const getSectionRep = async (sectionId) => {
  try {
    const sectionRep = await User.findOne({
      where: { 
        sectionId,
        isActive: true 
      },
      include: [
        {
          model: Role,
          as: 'role',
          where: { name: 'section-rep' }
        },
        {
          model: Employee,
          as: 'employee',
          attributes: ['id', 'firstName', 'lastName', 'email']
        }
      ]
    });
    return sectionRep;
  } catch (error) {
    console.error('Error fetching section rep:', error.message);
    return null;
  }
};

/**
 * Get HOD for a department
 */
const getHOD = async (departmentId) => {
  try {
    const hod = await User.findOne({
      where: { 
        departmentId,
        isActive: true 
      },
      include: [
        {
          model: Role,
          as: 'role',
          where: { name: 'hod' }
        },
        {
          model: Employee,
          as: 'employee',
          attributes: ['id', 'firstName', 'lastName', 'email']
        }
      ]
    });
    return hod;
  } catch (error) {
    console.error('Error fetching HOD:', error.message);
    return null;
  }
};

// ============================================================
// LOW STOCK ALERTS
// ============================================================

/**
 * Get low stock and critical stock items
 */
const getLowStockItems = async () => {
  try {
    // Get all PPE items with their stock levels
    const ppeItems = await PPEItem.findAll({
      include: [
        {
          model: Stock,
          as: 'stocks',
          attributes: ['id', 'quantity', 'size']
        }
      ]
    });

    const lowStockItems = [];
    const criticalStockItems = [];

    for (const item of ppeItems) {
      const totalStock = item.stocks?.reduce((sum, s) => sum + (s.quantity || 0), 0) || 0;
      const minLevel = item.minStockLevel || 10;

      if (totalStock < minLevel) {
        const stockItem = {
          id: item.id,
          name: item.name,
          itemCode: item.itemCode,
          category: item.category,
          currentStock: totalStock,
          minStockLevel: minLevel,
          deficit: minLevel - totalStock
        };

        if (totalStock <= minLevel * CRITICAL_STOCK_THRESHOLD) {
          criticalStockItems.push({ ...stockItem, status: 'critical' });
        } else {
          lowStockItems.push({ ...stockItem, status: 'low' });
        }
      }
    }

    return { lowStockItems, criticalStockItems };
  } catch (error) {
    console.error('Error fetching low stock items:', error.message);
    return { lowStockItems: [], criticalStockItems: [] };
  }
};

/**
 * Send low stock alert emails
 */
const sendLowStockAlerts = async () => {
  console.log('\n📦 Checking for low stock items...');
  
  const { lowStockItems, criticalStockItems } = await getLowStockItems();
  
  if (lowStockItems.length === 0 && criticalStockItems.length === 0) {
    console.log('✅ All stock levels are healthy');
    return;
  }

  // Get admin and stores users
  const adminUsers = await getUsersByRole('admin');
  const storesUsers = await getUsersByRole('stores');

  const recipients = [];
  
  for (const user of [...adminUsers, ...storesUsers]) {
    const email = user.employee?.email || user.email;
    if (email && !recipients.includes(email)) {
      recipients.push(email);
    }
  }

  if (recipients.length === 0) {
    console.log('⚠️ No recipients found for stock alerts');
    return;
  }

  // Build email content
  const allItems = [...criticalStockItems, ...lowStockItems];

  const content = `
    ${paragraph('This is the daily stock report. These PPE items need attention:')}
    ${paragraph(`Critical (at or below 30% of minimum): ${criticalStockItems.length}<br>Low (below minimum): ${lowStockItems.length}`)}
    ${createTable(
      ['Item', 'Code', 'In stock', 'Minimum', 'Status'],
      allItems.map(item => [escapeHtml(item.name), escapeHtml(item.itemCode || '-'), item.currentStock, item.minStockLevel, item.status === 'critical' ? 'Critical' : 'Low'])
    )}
    ${paragraph('Please reorder items that are running low.')}
  `;

  const mailOptions = {
    from: DEFAULT_FROM,
    to: recipients.join(', '),
    subject: `Daily stock report: ${criticalStockItems.length} critical, ${lowStockItems.length} low`,
    html: getEmailTemplate('Daily stock report', content, createActionButton(`${FRONTEND_URL}/v2/stock`, 'View stock'))
  };

  await sendEmail(mailOptions, 'DAILY_STOCK_ALERT');
  console.log(`📧 Stock alert sent to ${recipients.length} recipient(s)`);
};

// ============================================================
// UPCOMING RENEWAL REMINDERS
// ============================================================

/**
 * Get allocations with upcoming renewals
 */
const getUpcomingRenewals = async () => {
  try {
    const now = new Date();
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + RENEWAL_WARNING_DAYS);

    // Get all active allocations with PPE item info
    const allocations = await Allocation.findAll({
      where: {
        status: 'active'
      },
      include: [
        {
          model: PPEItem,
          as: 'ppeItem',
          attributes: ['id', 'name', 'itemCode', 'category', 'replacementFrequency']
        },
        {
          model: Employee,
          as: 'employee',
          attributes: ['id', 'firstName', 'lastName', 'email', 'worksNumber', 'sectionId'],
          include: [
            {
              model: Section,
              as: 'section',
              attributes: ['id', 'name', 'departmentId'],
              include: [
                {
                  model: Department,
                  as: 'department',
                  attributes: ['id', 'name']
                }
              ]
            }
          ]
        }
      ]
    });

    const upcomingRenewals = [];

    for (const alloc of allocations) {
      if (!alloc.issueDate || !alloc.ppeItem?.replacementFrequency) continue;

      // Calculate renewal date: issueDate + replacementFrequency months
      const issueDate = new Date(alloc.issueDate);
      const renewalDate = new Date(issueDate);
      renewalDate.setMonth(renewalDate.getMonth() + parseInt(alloc.ppeItem.replacementFrequency));

      // Check if renewal is due within the warning period
      if (renewalDate >= now && renewalDate <= futureDate) {
        const daysUntilRenewal = Math.ceil((renewalDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
        
        upcomingRenewals.push({
          allocationId: alloc.id,
          employee: alloc.employee,
          ppeItem: alloc.ppeItem,
          issueDate: alloc.issueDate,
          renewalDate,
          daysUntilRenewal,
          size: alloc.size,
          quantity: alloc.quantity
        });
      }
    }

    // Sort by days until renewal (most urgent first)
    upcomingRenewals.sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);

    return upcomingRenewals;
  } catch (error) {
    console.error('Error fetching upcoming renewals:', error.message);
    return [];
  }
};

/**
 * Send renewal reminder to an employee
 */
const sendEmployeeRenewalReminder = async (employee, renewals) => {
  if (!employee?.email) return;

  const content = `
    ${paragraph(`Hello ${escapeHtml(employee.firstName)} ${escapeHtml(employee.lastName)},`)}
    ${paragraph('These PPE items are due for renewal soon:')}
    ${createTable(
      ['PPE item', 'Size', 'Renewal date', 'Days left'],
      renewals.map(r => [escapeHtml(r.ppeItem.name), escapeHtml(r.size || 'N/A'), new Date(r.renewalDate).toLocaleDateString('en-GB'), r.daysUntilRenewal])
    )}
    ${paragraph('Please contact your section representative or Stores to arrange the renewal.')}
  `;

  const mailOptions = {
    from: DEFAULT_FROM,
    to: employee.email,
    subject: `PPE renewal reminder: ${renewals.length} item(s) due soon`,
    html: getEmailTemplate('PPE renewal reminder', content)
  };

  await sendEmail(mailOptions, 'EMPLOYEE_RENEWAL_REMINDER');
};

/**
 * Send renewal summary to management (Section Rep, HOD, Admin, Stores)
 */
const sendManagementRenewalSummary = async (renewalsByDepartment, recipientType, recipients) => {
  if (recipients.length === 0) return;

  let summaryContent = '';
  let totalRenewals = 0;

  for (const [deptName, data] of Object.entries(renewalsByDepartment)) {
    totalRenewals += data.renewals.length;
    
    summaryContent += `
      ${heading(`${escapeHtml(deptName)} (${data.renewals.length})`)}
      ${createTable(
        ['Employee', 'Works no.', 'PPE item', 'Due', 'Days'],
        data.renewals.slice(0, 10).map(r => [
          `${escapeHtml(r.employee.firstName)} ${escapeHtml(r.employee.lastName)}`,
          escapeHtml(r.employee.worksNumber || '-'),
          escapeHtml(r.ppeItem.name),
          new Date(r.renewalDate).toLocaleDateString('en-GB'),
          r.daysUntilRenewal,
        ])
      )}
      ${data.renewals.length > 10 ? paragraph(`And ${data.renewals.length - 10} more.`) : ''}
    `;
  }

  const urgentCount = Object.values(renewalsByDepartment)
    .flatMap(d => d.renewals)
    .filter(r => r.daysUntilRenewal <= 3).length;

  const content = `
    ${paragraph(`These employees have PPE due for renewal in the next ${RENEWAL_WARNING_DAYS} days.`)}
    ${paragraph(`Total: ${totalRenewals}<br>Due within 3 days: ${urgentCount}`)}
    ${summaryContent}
    ${paragraph('Please make sure these renewals are processed on time.')}
  `;

  const actionButton = createActionButton(`${FRONTEND_URL}/v2/allocations/renewals`, 'View renewals');

  const emailList = recipients.map(r => r.employee?.email || r.email).filter(Boolean);
  
  if (emailList.length === 0) return;

  const mailOptions = {
    from: DEFAULT_FROM,
    to: emailList.join(', '),
    subject: `PPE renewals due: ${totalRenewals} (${urgentCount} within 3 days)`,
    html: getEmailTemplate('PPE renewals due', content, actionButton)
  };

  await sendEmail(mailOptions, `${recipientType.toUpperCase()}_RENEWAL_SUMMARY`);
  console.log(`📧 Renewal summary sent to ${emailList.length} ${recipientType}(s)`);
};

/**
 * Process and send renewal reminders
 */
const sendRenewalReminders = async () => {
  console.log('\n🔔 Checking for upcoming PPE renewals...');
  
  const renewals = await getUpcomingRenewals();
  
  if (renewals.length === 0) {
    console.log('✅ No upcoming renewals in the next', RENEWAL_WARNING_DAYS, 'days');
    return;
  }

  console.log(`📋 Found ${renewals.length} upcoming renewal(s)`);

  // Group renewals by employee for individual emails
  const renewalsByEmployee = {};
  for (const renewal of renewals) {
    const empId = renewal.employee?.id;
    if (!empId) continue;
    
    if (!renewalsByEmployee[empId]) {
      renewalsByEmployee[empId] = {
        employee: renewal.employee,
        renewals: []
      };
    }
    renewalsByEmployee[empId].renewals.push(renewal);
  }

  // Group renewals by department for management summaries
  const renewalsByDepartment = {};
  for (const renewal of renewals) {
    const deptName = renewal.employee?.section?.department?.name || 'Unassigned';
    const deptId = renewal.employee?.section?.departmentId;
    
    if (!renewalsByDepartment[deptName]) {
      renewalsByDepartment[deptName] = {
        departmentId: deptId,
        renewals: []
      };
    }
    renewalsByDepartment[deptName].renewals.push(renewal);
  }

  // Group renewals by section for section rep summaries
  const renewalsBySection = {};
  for (const renewal of renewals) {
    const sectionId = renewal.employee?.sectionId;
    const sectionName = renewal.employee?.section?.name || 'Unassigned';
    
    if (!sectionId) continue;
    
    if (!renewalsBySection[sectionId]) {
      renewalsBySection[sectionId] = {
        sectionName,
        departmentId: renewal.employee?.section?.departmentId,
        renewals: []
      };
    }
    renewalsBySection[sectionId].renewals.push(renewal);
  }

  // 1. Send individual employee reminders
  console.log('\n👤 Sending employee reminders...');
  for (const data of Object.values(renewalsByEmployee)) {
    await sendEmployeeRenewalReminder(data.employee, data.renewals);
  }
  console.log(`✅ Sent reminders to ${Object.keys(renewalsByEmployee).length} employee(s)`);

  // 2. Send Section Rep summaries
  console.log('\n👥 Sending section rep summaries...');
  for (const [sectionId, data] of Object.entries(renewalsBySection)) {
    const sectionRep = await getSectionRep(sectionId);
    if (sectionRep) {
      const sectionSummary = { [data.sectionName]: data };
      await sendManagementRenewalSummary(sectionSummary, 'section-rep', [sectionRep]);
    }
  }

  // 3. Send HOD summaries (grouped by department)
  console.log('\n🏢 Sending HOD summaries...');
  for (const [deptName, data] of Object.entries(renewalsByDepartment)) {
    if (data.departmentId) {
      const hod = await getHOD(data.departmentId);
      if (hod) {
        const deptSummary = { [deptName]: data };
        await sendManagementRenewalSummary(deptSummary, 'hod', [hod]);
      }
    }
  }

  // 4. Send Admin summary (all departments)
  console.log('\n👔 Sending admin summary...');
  const adminUsers = await getUsersByRole('admin');
  if (adminUsers.length > 0) {
    await sendManagementRenewalSummary(renewalsByDepartment, 'admin', adminUsers);
  }

  // 5. Send Stores summary (all departments)
  console.log('\n📦 Sending stores summary...');
  const storesUsers = await getUsersByRole('stores');
  if (storesUsers.length > 0) {
    await sendManagementRenewalSummary(renewalsByDepartment, 'stores', storesUsers);
  }
};

// ============================================================
// MAIN EXECUTION
// ============================================================

const runScheduledNotifications = async () => {
  console.log('═══════════════════════════════════════════════════════════');
  console.log('🕐 PPE System - Scheduled Notifications');
  console.log('═══════════════════════════════════════════════════════════');
  console.log(`📅 Date: ${new Date().toLocaleString()}`);
  console.log('═══════════════════════════════════════════════════════════');

  try {
    // Test database connection
    await sequelize.authenticate();
    console.log('✅ Database connection established');

    // Run low stock alerts
    await sendLowStockAlerts();

    // Run renewal reminders
    await sendRenewalReminders();

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('✅ Scheduled notifications completed successfully');
    console.log('═══════════════════════════════════════════════════════════\n');

  } catch (error) {
    console.error('\n═══════════════════════════════════════════════════════════');
    console.error('❌ Error running scheduled notifications:', error.message);
    console.error('═══════════════════════════════════════════════════════════\n');
    process.exit(1);
  }
};

// Run if called directly
if (require.main === module) {
  runScheduledNotifications()
    .then(() => process.exit(0))
    .catch(error => {
      console.error('Fatal error:', error);
      process.exit(1);
    });
}

module.exports = {
  runScheduledNotifications,
  sendLowStockAlerts,
  sendRenewalReminders,
  getLowStockItems,
  getUpcomingRenewals
};
