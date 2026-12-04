const transporter = require('./mailer_transport.js');
const emailLogger = require('./email_logger.js');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../database/db');

const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://ppesystem.eurekasystems.biz').replace(/\/+$/, '');
const SYSTEM_NAME = 'PPE Management System';

// Single source of truth for the sender shown to recipients.
//
// The address MUST be the mailbox we authenticate to SMTP as - Gmail rejects
// anything else with "553 ... not owned by user" - so it defaults to
// EMAIL_USER. Only the display name is branded, which is what recipients
// actually see in their inbox.
const DEFAULT_FROM = process.env.EMAIL_FROM
  || (process.env.EMAIL_USER ? `"${SYSTEM_NAME}" <${process.env.EMAIL_USER}>` : SYSTEM_NAME);

/*
 * Plain transactional layout: one light column, a heading, short paragraphs, label/value
 * tables with thin dividers and a single button with the link repeated as text. Every
 * email also carries a text/plain part built from the same content.
 *
 * Values passed to these templates are HTML: callers escape user-typed text first
 * (escapeHtml below, or the v2 senders in src/modules/requests/notify.ts).
 */

const FONT = 'Arial, Helvetica, sans-serif';
const TEXT = '#1f2937';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const BUTTON = '#3730a3';

const P_STYLE = `margin: 0 0 16px; color: ${TEXT}; font-size: 15px; line-height: 1.6; font-family: ${FONT};`;
const H2_STYLE = `margin: 24px 0 8px; color: ${TEXT}; font-size: 16px; font-weight: 700; font-family: ${FONT};`;
const CELL_STYLE = `padding: 8px 12px 8px 0; border-bottom: 1px solid ${LINE}; color: ${TEXT}; font-size: 14px; vertical-align: top; font-family: ${FONT};`;
const LABEL_STYLE = `padding: 8px 12px 8px 0; border-bottom: 1px solid ${LINE}; color: ${MUTED}; font-size: 14px; width: 40%; vertical-align: top; font-family: ${FONT};`;
const HEAD_STYLE = `padding: 8px 12px 8px 0; border-bottom: 1px solid ${TEXT}; color: ${MUTED}; font-size: 12px; font-weight: 700; text-align: left; text-transform: uppercase; font-family: ${FONT};`;

/** A paragraph in the house style. */
const paragraph = (html) => `<p style="${P_STYLE}">${html}</p>`;

/** A small section heading. */
const heading = (html) => `<h2 style="${H2_STYLE}">${html}</h2>`;

/** Links open the v2 page for the record, whatever the recipient's role. */
const getRecordUrl = (recordType, recordId) => {
  const paths = {
    request: `/v2/requests/${recordId}`,
    employee: `/v2/employees/${recordId}`,
    budget: '/v2/budgets',
    stock: '/v2/stock',
    allocation: '/v2/allocations',
  };
  return `${FRONTEND_URL}${paths[recordType] || '/v2'}`;
};

/** A plain button followed by the link as text, for mail clients that drop buttons. */
const createActionButton = (url, text) => `
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin: 8px 0 16px;">
    <tr>
      <td style="background-color: ${BUTTON}; border-radius: 4px;">
        <a href="${url}" style="display: inline-block; padding: 10px 20px; color: #ffffff; font-size: 14px; font-weight: 700; text-decoration: none; font-family: ${FONT};">${text}</a>
      </td>
    </tr>
  </table>
  <p data-html-only style="margin: 0 0 16px; color: ${MUTED}; font-size: 13px; line-height: 1.5; font-family: ${FONT};">Or open this link: <a href="${url}" style="color: ${BUTTON}; word-break: break-all;">${url}</a></p>`;

/** Label/value rows with thin dividers. Extra colour arguments from older callers are ignored. */
const createInfoBox = (title, items) => `
  ${title ? heading(title) : ''}
  <table role="presentation" cellpadding="0" cellspacing="0" style="width: 100%; margin: 0 0 16px; border-collapse: collapse;">
    ${items.map((item) => `<tr><td style="${LABEL_STYLE}">${item.label}</td><td style="${CELL_STYLE}">${item.value}</td></tr>`).join('')}
  </table>`;

/** A simple data table: header row in small grey capitals, thin dividers, no fills. */
const createTable = (headers, rows, emptyText = 'None') => {
  if (!rows.length) return paragraph(emptyText);
  return `
  <table role="presentation" cellpadding="0" cellspacing="0" style="width: 100%; margin: 0 0 16px; border-collapse: collapse;">
    <tr>${headers.map((h) => `<th style="${HEAD_STYLE}">${h}</th>`).join('')}</tr>
    ${rows.map((cells) => `<tr>${cells.map((c) => `<td style="${CELL_STYLE}">${c}</td>`).join('')}</tr>`).join('')}
  </table>`;
};

const itemsTable = (items, sizeFallback = 'N/A') =>
  createTable(
    ['PPE item', 'Quantity', 'Size'],
    (items || []).map((item) => [item.ppeName || item.name, item.quantity, item.size || sizeFallback])
  );

const DEFAULT_FOOTER = `This is an automated message from the ${SYSTEM_NAME}. Please do not reply to this email.`;

/** The page around the content. `actionButton` is HTML from createActionButton. */
const getEmailTemplate = (title, content, actionButton = null, footer = null) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f5f6f8;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="width: 100%; background-color: #f5f6f8;">
    <tr>
      <td style="padding: 24px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" style="width: 100%; max-width: 600px; margin: 0 auto; background-color: #ffffff; border: 1px solid ${LINE};">
          <tr>
            <td style="padding: 24px 28px 0; color: ${MUTED}; font-size: 13px; font-family: ${FONT};">${SYSTEM_NAME}</td>
          </tr>
          <tr>
            <td style="padding: 8px 28px 0;">
              <h1 style="margin: 0 0 16px; color: ${TEXT}; font-size: 22px; font-weight: 700; line-height: 1.3; font-family: ${FONT};">${title}</h1>
              ${content}
              ${actionButton || ''}
            </td>
          </tr>
          <tr>
            <td style="padding: 16px 28px 24px; border-top: 1px solid ${LINE}; color: ${MUTED}; font-size: 12px; line-height: 1.5; font-family: ${FONT};">${footer || DEFAULT_FOOTER}</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

/**
 * The text/plain part: the same content with tags removed. Links keep their address,
 * table cells on one row are separated by " | ", block elements become line breaks. The
 * button's repeated link is HTML-only, since the text part already shows the address.
 */
const htmlToText = (html) =>
  String(html)
    .replace(/<(head|style|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<p data-html-only[^>]*>[\s\S]*?<\/p>/gi, '')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const text = label.replace(/<[^>]+>/g, '').trim();
      return text === href || !text ? href : `${text} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>\s*<t[dh][^>]*>/gi, ' | ')
    .replace(/<\/tr>\s*/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<\/(p|h1|h2|h3|li|ul|table|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m])
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/**
 * Encodes user-typed text for the HTML templates below. The templates take values as raw
 * HTML (v2 pre-escapes in requests/notify.ts), so v1 callers escape free text themselves.
 */
const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Name fields escaped for a template; the address is left as is for the To header. A request
 * with no employee (a visitor) gets a placeholder name instead of failing the send.
 */
const toEmailRecipient = (person) =>
  person
    ? { firstName: escapeHtml(person.firstName), lastName: escapeHtml(person.lastName), email: person.email }
    : { firstName: 'Visitor', lastName: '', email: null };

/**
 * Format date for display
 */
const formatDate = (date) => {
  if (!date) return 'N/A';
  return new Date(date).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

/**
 * Send email with error handling and logging. A missing text part is derived from the HTML.
 */
// Email types a person can switch off for themselves (v2 Account > Email notifications)
const MUTABLE = {
  REQUEST_SUBMITTED_TO_HOD: 'approvals',
  REQUEST_APPROVED_TO_STORES: 'approvals',
  REQUEST_REJECTED: 'rejected',
  PPE_READY_FOR_COLLECTION: 'issued',
  PPE_PARTIALLY_FULFILLED: 'issued',
  REQUEST_PROCESSED: 'issued',
  EMPLOYEE_MOVE: 'moves',
};

/** Drops addresses whose owner, through an active account, switched this kind of email off. */
const withoutMuted = async (kind, to) => {
  const emails = (Array.isArray(to) ? to : String(to).split(',')).map((e) => e.trim()).filter(Boolean);
  if (!kind || emails.length === 0) return emails;
  try {
    const muted = await sequelize.query(
      `SELECT LOWER(e.email) AS email FROM email_mutes m
         JOIN users u ON u.id = m.user_id AND u.is_active
         JOIN employees e ON e.id = u.employee_id
        WHERE m.kind = :kind AND LOWER(e.email) IN (:emails)`,
      { replacements: { kind, emails: emails.map((e) => e.toLowerCase()) }, type: QueryTypes.SELECT }
    );
    const off = new Set(muted.map((r) => r.email));
    return emails.filter((e) => !off.has(e.toLowerCase()));
  } catch (error) {
    // A preference lookup failing is no reason to lose the email
    console.error('Email preference lookup failed:', error.message);
    return emails;
  }
};

const sendEmail = async (mailOptions, emailType) => {
  // Visitors and staff without an address are normal; skip instead of logging a transport error.
  if (!mailOptions.to || mailOptions.to.length === 0) return { success: false, error: 'No recipient' };
  if (MUTABLE[emailType]) {
    const to = await withoutMuted(MUTABLE[emailType], mailOptions.to);
    if (to.length === 0) return { success: false, error: 'Muted' };
    mailOptions = { ...mailOptions, to: to.join(', ') };
  }
  const options = mailOptions.text || !mailOptions.html ? mailOptions : { ...mailOptions, text: htmlToText(mailOptions.html) };
  try {
    const result = await transporter.sendMail(options);
    emailLogger.logEmailSent(options.to, options.subject, emailType);
    return { success: true, messageId: result.messageId };
  } catch (error) {
    emailLogger.logEmailError(options.to, options.subject, emailType, error);
    console.error(`Failed to send ${emailType} email:`, error.message);
    return { success: false, error: error.message };
  }
};

const recipientList = (recipients) => (Array.isArray(recipients) ? recipients.join(', ') : recipients);

// ==================== EMPLOYEE ONBOARDING EMAILS ====================

/**
 * Send email when employee is added to the system (no credentials)
 */
const sendEmployeeOnboardedEmail = async (employee) => {
  const content = `
    ${paragraph(`Hello ${employee.firstName} ${employee.lastName},`)}
    ${paragraph(`You have been added to the ${SYSTEM_NAME}, which records the personal protective equipment (PPE) issued to you.`)}
    ${createInfoBox('Your details', [
      { label: 'Works number', value: employee.worksNumber },
      { label: 'Department', value: employee.department || 'To be assigned' },
      { label: 'Section', value: employee.section || 'To be assigned' },
      { label: 'Job title', value: employee.jobTitle || 'To be assigned' },
    ])}
    ${paragraph('Your PPE is issued according to your job title. If you need access to the system, contact your section representative or administrator.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: employee.email,
    subject: `Welcome to the ${SYSTEM_NAME}`,
    html: getEmailTemplate(`Welcome to the ${SYSTEM_NAME}`, content),
  }, 'EMPLOYEE_ONBOARDED');
};

/*
 * The three account emails below take plain text from their v1 callers and escape it here,
 * so a password like "a<b&c" arrives exactly as set.
 */

/**
 * Send email when employee is promoted to system user with credentials
 */
const sendUserCredentialsEmail = async (user, temporaryPassword, roles) => {
  const rolesList = Array.isArray(roles) ? roles.join(', ') : roles;

  const content = `
    ${paragraph(`Hello ${escapeHtml(user.firstName)} ${escapeHtml(user.lastName)},`)}
    ${paragraph(`You now have access to the ${SYSTEM_NAME}.`)}
    ${createInfoBox(null, [
      { label: 'Username', value: escapeHtml(user.username) },
      { label: 'Temporary password', value: escapeHtml(temporaryPassword) },
      { label: 'Role', value: escapeHtml(rolesList) },
    ])}
    ${paragraph('You will be asked to choose a new password when you first sign in.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: user.email,
    subject: `Your ${SYSTEM_NAME} account`,
    html: getEmailTemplate('Your account is ready', content, createActionButton(`${FRONTEND_URL}/v2/login`, 'Sign in')),
  }, 'USER_CREDENTIALS');
};

/**
 * Send password reset request notification to Admin
 */
const sendPasswordResetRequestToAdmin = async (user, adminEmails) => {
  const content = `
    ${paragraph('Someone asked to reset the password for this account.')}
    ${createInfoBox(null, [
      { label: 'User', value: escapeHtml(user.name) },
      { label: 'Username', value: escapeHtml(user.username) },
      { label: 'Email', value: escapeHtml(user.email || 'Not specified') },
      { label: 'Reason', value: escapeHtml(user.reason || 'None given') },
      { label: 'Requested', value: formatDate(new Date()) },
    ])}
    ${paragraph('If the request is genuine, reset the password from Users &amp; roles.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: recipientList(adminEmails),
    subject: `Password reset request - ${user.name}`,
    html: getEmailTemplate('Password reset request', content, createActionButton(`${FRONTEND_URL}/v2/admin/users`, 'Open Users &amp; roles')),
  }, 'PASSWORD_RESET_REQUEST');
};

/**
 * Send new password to user (after Admin reset)
 */
const sendPasswordResetEmail = async (user, newPassword) => {
  const content = `
    ${paragraph(`Hello ${escapeHtml(user.firstName)} ${escapeHtml(user.lastName)},`)}
    ${paragraph('An administrator has reset your password.')}
    ${createInfoBox(null, [
      { label: 'Username', value: escapeHtml(user.username) },
      { label: 'Temporary password', value: escapeHtml(newPassword) },
    ])}
    ${paragraph('You will be asked to choose a new password when you next sign in.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: user.email,
    subject: `Your ${SYSTEM_NAME} password was reset`,
    html: getEmailTemplate('Your password was reset', content, createActionButton(`${FRONTEND_URL}/v2/login`, 'Sign in')),
  }, 'PASSWORD_RESET_COMPLETE');
};

const TIME_ZONE = process.env.TIMEZONE || 'Africa/Harare';

/** With the zone, since readers may not share the server's clock. */
const formatExpiry = (date) =>
  new Date(date).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: TIME_ZONE,
    timeZoneName: 'short',
  });

/**
 * A one-time set-password link: an invite for a new account or a password reset. Takes plain
 * text and escapes it here. `contact` is who to ask for help, e.g. the administrator.
 */
const sendPasswordLinkEmail = async (purpose, { to, name, username, url, expiresAt, contact }) => {
  const invite = purpose === 'invite';
  const title = invite ? 'Set up your PPE System account' : 'Reset your PPE System password';
  const help = contact
    ? `If you have questions, contact ${escapeHtml(contact)}.`
    : 'If you have questions, contact your PPE System administrator.';
  const content = `
    ${paragraph(`Hello ${escapeHtml(name)},`)}
    ${paragraph(invite
      ? `An account has been created for you on the ${SYSTEM_NAME}. Choose a password to start using it.`
      : `We received a request to reset the password for your ${SYSTEM_NAME} account.`)}
    ${createInfoBox(null, [
      { label: 'Username', value: escapeHtml(username) },
      { label: 'Link expires', value: formatExpiry(expiresAt) },
    ])}
    ${createActionButton(url, invite ? 'Set your password' : 'Choose a new password')}
    ${paragraph(`The link works once. ${invite
      ? 'If it expires, ask your administrator to send a new one.'
      : 'If you did not ask for this, ignore this email: your password will not change.'}`)}
    ${paragraph(help)}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to,
    subject: title,
    html: getEmailTemplate(title, content),
  }, invite ? 'ACCOUNT_INVITE' : 'PASSWORD_RESET_LINK');
};

// ==================== PPE REQUEST WORKFLOW EMAILS ====================

const requestRef = (request) => `#${request.requestNumber || request.id}`;

/**
 * Send notification to HOD when PPE request is submitted
 */
const sendRequestSubmittedToHOD = async (request, employee, hod) => {
  const content = `
    ${paragraph(`Hello ${hod.firstName} ${hod.lastName},`)}
    ${paragraph('A PPE request is waiting for your approval.')}
    ${createInfoBox(null, [
      { label: 'Reference', value: requestRef(request) },
      { label: 'Employee', value: `${employee.firstName} ${employee.lastName}` },
      { label: 'Works number', value: employee.worksNumber },
      { label: 'Department', value: employee.department || 'N/A' },
      { label: 'Section', value: employee.section || 'N/A' },
      { label: 'Submitted', value: formatDate(request.createdAt) },
      ...(request.reason ? [{ label: 'Reason', value: request.reason }] : []),
    ])}
    ${heading('Items')}
    ${itemsTable(request.items)}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: hod.email,
    subject: `PPE request for approval - ${employee.firstName} ${employee.lastName}`,
    html: getEmailTemplate('PPE request for approval', content, createActionButton(getRecordUrl('request', request.id), 'Review request')),
  }, 'REQUEST_SUBMITTED_TO_HOD');
};

/**
 * Send notification to Stores when HOD approves request
 */
const sendRequestApprovedToStores = async (request, employee, approvedBy, storesEmails) => {
  const content = `
    ${paragraph('A PPE request has been approved by the head of department and is ready for stores.')}
    ${createInfoBox(null, [
      { label: 'Reference', value: requestRef(request) },
      { label: 'Employee', value: `${employee.firstName} ${employee.lastName}` },
      { label: 'Works number', value: employee.worksNumber },
      { label: 'Department', value: employee.department || 'N/A' },
      { label: 'Section', value: employee.section || 'N/A' },
      { label: 'Approved by', value: `${approvedBy.firstName} ${approvedBy.lastName}` },
      { label: 'Approved', value: formatDate(new Date()) },
    ])}
    ${heading('Items to issue')}
    ${itemsTable(request.items)}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: recipientList(storesEmails),
    subject: `PPE request ready for stores ${requestRef(request)}`,
    html: getEmailTemplate('PPE request ready for stores', content, createActionButton(getRecordUrl('request', request.id), 'Open request')),
  }, 'REQUEST_APPROVED_TO_STORES');
};

/**
 * Send notification to employee when PPE is ready for collection
 */
const sendPPEReadyForCollection = async (request, employee, allocations) => {
  const content = `
    ${paragraph(`Hello ${employee.firstName} ${employee.lastName},`)}
    ${paragraph(`Your PPE request ${requestRef(request)} has been processed. Please collect your items from Stores.`)}
    ${heading('Items')}
    ${(allocations || []).length ? itemsTable(allocations, 'Standard') : paragraph('See Stores for details.')}
    ${paragraph('Bring your employee ID, check the items before you leave, and sign for them at collection.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: employee.email,
    subject: `Your PPE is ready for collection ${requestRef(request)}`,
    html: getEmailTemplate('Your PPE is ready for collection', content),
  }, 'PPE_READY_FOR_COLLECTION');
};

/**
 * Send notification when request is rejected
 */
const sendRequestRejectedEmail = async (request, employee, rejectedBy, reason) => {
  const content = `
    ${paragraph(`Hello ${employee.firstName} ${employee.lastName},`)}
    ${paragraph(`Your PPE request ${requestRef(request)} was not approved.`)}
    ${createInfoBox(null, [
      { label: 'Rejected by', value: `${rejectedBy.firstName} ${rejectedBy.lastName}` },
      { label: 'Date', value: formatDate(new Date()) },
      ...(reason ? [{ label: 'Reason', value: reason }] : []),
    ])}
    ${paragraph('If you have questions, contact your section representative or head of department.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: employee.email,
    subject: `PPE request not approved ${requestRef(request)}`,
    html: getEmailTemplate('PPE request not approved', content),
  }, 'REQUEST_REJECTED');
};

const allocatedAndPending = (allocated, pending) => `
    ${heading('Issued')}
    ${itemsTable(allocated, 'Standard')}
    ${heading('Still to come')}
    ${itemsTable(pending)}`;

/**
 * Stores issued part of a request: tell the employee what to collect and what is still owed.
 * Lines are { ppeName, quantity, size } with HTML-safe values.
 */
const sendPartiallyFulfilledEmail = async (to, request, employee, allocated, pending) => {
  const content = `
    ${paragraph(`Hello ${employee.firstName} ${employee.lastName},`)}
    ${paragraph(`Part of your PPE request ${requestRef(request)} is ready for collection from Stores. The rest will follow when stock arrives, and we will email you then.`)}
    ${allocatedAndPending(allocated, pending)}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to,
    subject: `Part of your PPE is ready ${requestRef(request)}`,
    html: getEmailTemplate('Part of your PPE is ready', content, createActionButton(getRecordUrl('request', request.id), 'View request')),
  }, 'PPE_PARTIALLY_FULFILLED');
};

/** Stores issued a request: tell the section representatives so they can send the employee to collect. */
const sendRequestProcessedEmail = async (to, request, employee, allocated, pending) => {
  const content = `
    ${paragraph(`Stores have processed PPE request ${requestRef(request)} for ${employee.firstName} ${employee.lastName} (${employee.worksNumber}).`)}
    ${allocatedAndPending(allocated, pending)}
    ${paragraph('Please ask the employee to collect the issued items from Stores.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: recipientList(to),
    subject: `PPE request processed ${requestRef(request)}`,
    html: getEmailTemplate('PPE request processed', content, createActionButton(getRecordUrl('request', request.id), 'View request')),
  }, 'REQUEST_PROCESSED');
};

// ==================== STOCK & SYSTEM ALERTS ====================

/**
 * Send low stock alert to Admin and Stores
 */
const sendLowStockAlert = async (items, recipients) => {
  const content = `
    ${paragraph(`${items.length} PPE item(s) are at or below their minimum stock level.`)}
    ${createTable(
      ['Item', 'Code', 'In stock', 'Minimum'],
      items.map((item) => [item.name, item.itemCode || '-', item.currentStock, item.minStockLevel])
    )}
    ${paragraph('Please reorder these items before they run out.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: recipientList(recipients),
    subject: `Low stock: ${items.length} item(s) below minimum`,
    html: getEmailTemplate('Low stock', content, createActionButton(getRecordUrl('stock'), 'View stock')),
  }, 'LOW_STOCK_ALERT');
};

/**
 * Send pending requests reminder
 */
const sendPendingRequestsReminder = async (requests, recipient) => {
  const content = `
    ${paragraph(`Hello ${recipient.firstName} ${recipient.lastName},`)}
    ${paragraph(`${requests.length} PPE request(s) are waiting for your action.`)}
    ${createTable(
      ['Reference', 'Employee', 'Submitted', 'Status'],
      requests.slice(0, 10).map((req) => [requestRef(req), req.employeeName || 'N/A', formatDate(req.createdAt), req.status])
    )}
    ${requests.length > 10 ? paragraph(`And ${requests.length - 10} more.`) : ''}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: recipient.email,
    subject: `${requests.length} PPE request(s) waiting for you`,
    html: getEmailTemplate('Requests waiting for you', content, createActionButton(`${FRONTEND_URL}/v2/requests`, 'View requests')),
  }, 'PENDING_REQUESTS_REMINDER');
};

// ==================== BUDGET NOTIFICATIONS ====================

const money = (value) => `$${parseFloat(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Send budget allocation notification to HOD
 */
const sendBudgetAllocatedEmail = async (budget, department, hod) => {
  const fiscalYear = budget.fiscalYear || new Date().getFullYear();
  const content = `
    ${paragraph(`Hello ${hod.firstName} ${hod.lastName},`)}
    ${paragraph('A PPE budget has been allocated to your department.')}
    ${createInfoBox(null, [
      { label: 'Department', value: department.name },
      { label: 'Fiscal year', value: fiscalYear },
      { label: 'Amount', value: money(budget.allocatedAmount || budget.amount) },
      { label: 'Effective', value: formatDate(budget.startDate || budget.createdAt) },
    ])}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: hod.email,
    subject: `PPE budget allocated - ${department.name} - FY${fiscalYear}`,
    html: getEmailTemplate('PPE budget allocated', content, createActionButton(getRecordUrl('budget'), 'View budget')),
  }, 'BUDGET_ALLOCATED');
};

/**
 * Send budget threshold warning
 */
const sendBudgetThresholdWarning = async (budget, department, recipients, percentUsed) => {
  const fiscalYear = budget.fiscalYear || new Date().getFullYear();
  const content = `
    ${paragraph(`The PPE budget for ${department.name} is ${percentUsed.toFixed(1)}% used.`)}
    ${createInfoBox(null, [
      { label: 'Allocated', value: money(budget.allocatedAmount) },
      { label: 'Spent', value: money(budget.spentAmount) },
      { label: 'Remaining', value: money(budget.allocatedAmount - (budget.spentAmount || 0)) },
    ])}
    ${paragraph('Please review spending and adjust the budget if needed.')}
  `;

  return sendEmail({
    from: DEFAULT_FROM,
    to: recipientList(recipients),
    subject: `Budget alert: ${department.name} at ${percentUsed.toFixed(0)}% - FY${fiscalYear}`,
    html: getEmailTemplate('Budget alert', content, createActionButton(getRecordUrl('budget'), 'View budgets')),
  }, 'BUDGET_THRESHOLD_WARNING');
};

// ==================== GENERIC EMAIL FUNCTION ====================

/**
 * Send generic email
 */
const sendGenericEmail = async (to, subject, htmlContent) =>
  sendEmail({ from: DEFAULT_FROM, to, subject, html: htmlContent }, 'GENERIC');

/**
 * Send email using template
 */
/** emailType lets people mute the kind of email (see MUTABLE) */
const sendTemplatedEmail = async (to, subject, title, content, actionUrl = null, actionText = null, emailType = 'TEMPLATED') =>
  sendEmail({
    from: DEFAULT_FROM,
    to,
    subject,
    html: getEmailTemplate(title, content, actionUrl ? createActionButton(actionUrl, actionText || 'View details') : null),
  }, emailType);

module.exports = {
  withoutMuted,
  escapeHtml,
  toEmailRecipient,
  // Employee Onboarding
  sendEmployeeOnboardedEmail,
  sendUserCredentialsEmail,
  sendPasswordResetRequestToAdmin,
  sendPasswordResetEmail,
  sendPasswordLinkEmail,

  // PPE Request Workflow
  sendRequestSubmittedToHOD,
  sendRequestApprovedToStores,
  sendPPEReadyForCollection,
  sendRequestRejectedEmail,
  sendPartiallyFulfilledEmail,
  sendRequestProcessedEmail,

  // Stock & System Alerts
  sendLowStockAlert,
  sendPendingRequestsReminder,

  // Budget Notifications
  sendBudgetAllocatedEmail,
  sendBudgetThresholdWarning,

  // Generic
  sendEmail,
  sendGenericEmail,
  sendTemplatedEmail,

  // Utilities
  getEmailTemplate,
  createActionButton,
  createInfoBox,
  createTable,
  paragraph,
  heading,
  htmlToText,
  formatDate,
  FRONTEND_URL,
  SYSTEM_NAME,
  DEFAULT_FROM,
};
