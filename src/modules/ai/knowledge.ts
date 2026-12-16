/*
 * How the PPE system works, for Abi's `help` tool. Kept next to the code it describes: when a rule
 * changes, change its entry here too. Searched with BM25, so plain words people would type matter
 * more than polish.
 */

type Entry = { title: string; keywords?: string; body: string };

export const KNOWLEDGE: Entry[] = [
  {
    title: 'Roles and what each can do',
    keywords: 'role permission access who can admin sheq hod head of department department rep section rep stores',
    body: `- **Section rep**: raises PPE requests for employees in their section, approves requests at the first stage, reports failures, and can record visitor PPE. Sees their own section; the employee list shows their whole department read-only.
- **HOD (head of department)**: approves requests for their department, approves department bulk requests, can issue from the department store, and sees requests, failures and spend for the whole department.
- **Department rep**: runs the department store with the HOD: raises bulk requests, issues PPE from the department store and records visitor PPE.
- **Stores**: final approval, issues PPE from the main store, manages stock, transfers stock to department stores, and replaces failed PPE.
- **SHEQ**: reviews failure reports, sees stock, compliance and failure analysis everywhere, reviews anomaly flags, and edits the PPE matrix.
- **Admin**: everything, including users, settings, organisation and the audit log.`,
  },
  {
    title: 'How a PPE request moves through approval',
    keywords: 'request workflow approve approval stage status pending hod-review stores-review approved fulfilled steps process',
    body: `1. A **section rep** raises the request on **Requests → New request** and confirms the details. Confirming counts as the section rep's approval, so it goes straight to the HOD.
2. The **HOD** approves or rejects it (status *hod-review*).
3. **Stores** approves or rejects it (status *stores-review*).
4. Once *approved*, Stores issues the PPE. If only some items are available it becomes *partially-fulfilled* until the rest is issued; then *fulfilled*.
A request raised by an admin on someone's behalf starts at *pending* and waits for the section rep. A pending request can be cancelled by the person who raised it. Once approved it can no longer be rejected.`,
  },
  {
    title: 'Request statuses explained',
    keywords: 'status meaning pending sheq-review dept-rep-review hod-review stores-review approved partially-fulfilled fulfilled rejected cancelled',
    body: `- *pending*: waiting for the section rep.
- *hod-review*: waiting for the HOD.
- *stores-review*: waiting for Stores to approve.
- *approved*: approved and waiting to be issued by Stores.
- *partially-fulfilled*: some items issued, the rest still to come (some lines may be back-ordered).
- *fulfilled*: everything issued.
- *rejected*: stopped by an approver, with their comment.
- *cancelled*: withdrawn by the requester, or cancelled automatically when the employee left.
- *sheq-review* and *dept-rep-review* only appear on older requests.`,
  },
  {
    title: 'Request types',
    keywords: 'type new replacement emergency annual renewal visitor',
    body: `- **New**: first issue, for example a new starter.
- **Annual**: renewal of PPE that has reached its replacement date.
- **Replacement**: PPE that is lost, damaged or failed before its date.
- **Emergency**: urgent need; visitor PPE with no department stock also goes to Stores as an emergency.`,
  },
  {
    title: 'Approving your own PPE is not allowed',
    keywords: 'own request self approval myself my own ppe independent approver',
    body: `Nobody approves, rejects or issues a request for their own employee record. A section rep's own request skips their stage and goes to the HOD. An HOD's own request skips the HOD stage and goes to Stores, which is the independent check. Stores or admin requests for themselves wait for another Stores user or an admin. The request page shows "Waiting for an independent approver" when this applies.`,
  },
  {
    title: 'Issuing PPE, other sizes and substitutes',
    keywords: 'issue fulfil fulfilment queue substitute alternative size back-order back order partial out of stock',
    body: `Stores issues approved requests from **Fulfilment** (or the request page). Each line shows whether the exact item and size is in stock, another size is, an alternative item is, or nothing is. Stores can issue another size or an alternative item with a reason; the system records what was requested and what was issued. What is available is issued and the rest stays open; Stores can mark a line *back-ordered*, and the requester is told.`,
  },
  {
    title: 'Renewals and replacement periods',
    keywords: 'renewal due expire expiry replacement period frequency months when next heavy use overdue reminder',
    body: `Every PPE item has a replacement period in months in the catalogue. An item falls due for renewal on its issue date plus that period. Job titles marked **heavy use** use the item's shorter heavy-use period. Items due soon and overdue are listed on **Allocations → Renewals**, and section reps get a daily digest of renewals coming due. Items marked "issued only on request" do not fall due on their own.`,
  },
  {
    title: 'PPE matrix: what each job needs',
    keywords: 'matrix job title section entitlement required mandatory what ppe does a job need eligible eligibility',
    body: `The **PPE matrix** says which items, and how many, each job title needs; a section matrix adds items for everyone in a section. Mandatory items count towards compliance. When raising a request the system checks the employee's matrix, when they last got the item and whether it is due. SHEQ and Stores edit the matrix on **PPE matrix**; before saving they see who the change affects.`,
  },
  {
    title: 'Compliance',
    keywords: 'compliance compliant full partial none no-matrix missing expired',
    body: `An employee is **fully compliant** when they hold every mandatory item their job title and section need, and none is past its renewal date. **Partial** means some are missing or expired, **none** means they hold none, and **no matrix** means their job title has no PPE set up yet. Newly required items after a transfer only count after a grace period (14 days by default). Exited employees and visitors are not counted.`,
  },
  {
    title: 'Moving an employee to another section, department or job title',
    keywords: 'transfer move change section department job title new role accept receiving hod',
    body: `Changing an employee's section, department or job title is a transfer. Before saving, the screen shows the open requests that move, and the PPE difference: items the new job needs (tick to raise a request straight away) and items they hold but no longer need (marked *not required*, so they stop falling due). Job titles belong to sections, so a section move needs a job title from the new section. A move within a department is done by its HOD or department rep. A move into another department waits until the **receiving HOD or an admin accepts** it; both are notified by the system and by email.`,
  },
  {
    title: 'Employee status: active, suspended, exited (archived)',
    keywords: 'exit exited leave left resign dismissed archive archived suspend suspended deactivate rehire rejoin terminated',
    body: `Employees are **Active**, **Suspended** (temporarily off, may return) or **Exited** (archived: left the company, with an exit date and reason such as resigned, dismissed, contract ended, deceased or transferred out). Exiting cancels the person's open requests and closes the PPE they hold, with an optional returns checklist; their history stays readable. Exited people cannot get new PPE and drop out of compliance and renewals. An admin can **rehire** them on the same works number, and their history continues. Employees deactivated in the old system were archived as exited.`,
  },
  {
    title: 'PPE transcript of an employee',
    keywords: 'transcript history employee record all ppe issued since joining export pdf excel',
    body: `Every employee has a **PPE transcript** (Employees → the person → PPE transcript): every item issued since joining, with date, size, quantity, cost, reason, the request it came from, who approved and issued it, which store it came from and its renewal status, plus their transfers. It can be exported to PDF or Excel.`,
  },
  {
    title: 'Reporting failed or damaged PPE',
    keywords: 'failure failed damaged broken torn lost stolen report replace replacement review sheq premature early',
    body: `A failure report records PPE that failed, was damaged or lost before its date, with the suspected cause. **SHEQ** reviews it (approve or reject, and the confirmed cause). If approved, **Stores** replaces the item. A failure is *premature* when it happens before the item's expected life; SHEQ's **Failure reports → Analytics** groups early failures by item, batch, supplier, section, job title and person to show the likely cause.`,
  },
  {
    title: 'Quarantining a batch',
    keywords: 'quarantine batch defective supplier claim block stock',
    body: `Stores or SHEQ can quarantine a stock line (a batch) that fails early or is defective. Quarantined stock cannot be issued or transferred until it is released.`,
  },
  {
    title: 'Department stores and bulk requests',
    keywords: 'department store bulk request transfer stock to department issue from department minimum level low stock return to main store',
    body: `Each department can hold its own stock. The department rep or HOD raises a **bulk request** for quantities by item and size; the HOD approves it and Stores sends the stock, which is a transfer from the main store, not an issue. The department rep or HOD then issues to employees from **Department store**; that creates the same record, renewal date and cost as a Stores issue, and the budget is charged when PPE reaches a person. Department stock can be counted, adjusted with a reason, or returned to the main store. Each line can have a minimum level; when stock drops to it, the HOD, department rep and Stores are alerted.`,
  },
  {
    title: 'Visitor PPE',
    keywords: 'visitor contractor guest company issue return id number phone',
    body: `Department users record a visitor (name, company, ID number **or** phone number, host section, visit date) on **Visitor PPE** and issue PPE from their department store straight away. If the department has no stock, those items go to Stores as an emergency request. Visitor PPE can be marked returned, is reported separately and never counts towards employee compliance.`,
  },
  {
    title: 'Notifications and email',
    keywords: 'notification bell alert email mute switch off unsubscribe inbox',
    body: `The bell at the top shows in-app notifications: requests waiting for you, decisions, PPE ready, failures, low stock, renewals, transfers and budget alerts. Emails follow the site's notification settings. Each person can switch off request emails (waiting for approval, rejected, issued) from the account menu → **Email notifications**; account and security emails cannot be switched off.`,
  },
  {
    title: 'Budgets and spend',
    keywords: 'budget spend cost money department budget alert threshold forecast',
    body: `Each department has a yearly PPE budget on **Budgets**. Spend is charged when PPE is issued to a person, at the stock line's unit price. HODs and admins are alerted when a department passes the alert threshold (80% by default). The demand forecast estimates renewals coming due against stock on hand and the cost to cover the gap.`,
  },
  {
    title: 'Stock in the main store',
    keywords: 'stock level main store reorder low stock receive count adjust batch size',
    body: `Stores manages main-store stock on **Stock**: lines by item, size and batch, with quantity, unit price and reorder level. Every change (receipt, issue, transfer, return, adjustment) is recorded in the stock movements ledger. Stores and SHEQ are alerted daily about lines at or below their reorder level. SHEQ can see stock but not change it.`,
  },
  {
    title: 'Anomaly flags',
    keywords: 'anomaly fraud suspicious flag pattern review sheq',
    body: `Nightly checks flag unusual patterns, such as PPE issued before it is due, the same person requesting and approving, repeated lost items, batches failing early or department stock that does not add up. SHEQ reviews each flag on **Anomalies** and records a decision; every decision is audited.`,
  },
  {
    title: 'Signing in, passwords and two-step verification',
    keywords: 'login sign in password forgot reset 2fa two factor authenticator idle timeout signed out',
    body: `New users get an email link to set their password. Forgotten passwords are reset from the sign-in page. You are signed out after a period of inactivity set by the admin. If the admin requires two-step verification, you set it up with an authenticator app on your next sign-in.`,
  },
  {
    title: 'About Abi, the PPE assistant',
    keywords: 'abi abital assistant ai what can you do limits wrong',
    body: `Abi (short for Abital) answers questions from the system's own data, with your own access: you only ever get answers about what you can see on screen. Abi can only read; it cannot raise, approve or change anything. It runs on free AI models, so at busy times it may ask you to try again later. Check important figures on the screen before acting on them.`,
  },
];

const tokenize = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

const docs = KNOWLEDGE.map((e) => {
  // The title and keywords count double: they are what people tend to ask with
  const heading = tokenize(`${e.title} ${e.keywords ?? ''}`);
  const words = [...heading, ...heading, ...tokenize(e.body)];
  const tf = new Map<string, number>();
  words.forEach((w) => tf.set(w, (tf.get(w) ?? 0) + 1));
  return { entry: e, tf, length: words.length };
});
const avgLength = docs.reduce((n, d) => n + d.length, 0) / docs.length;
const df = new Map<string, number>();
docs.forEach((d) => d.tf.forEach((_, w) => df.set(w, (df.get(w) ?? 0) + 1)));

/** The best few entries for a question, by BM25 */
export const searchKnowledge = (q: string, limit = 3) => {
  const terms = [...new Set(tokenize(q))];
  return docs
    .map((d) => ({
      d,
      score: terms.reduce((sum, t) => {
        const f = d.tf.get(t);
        if (!f) return sum;
        const idf = Math.log(1 + (docs.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
        return sum + (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.length / avgLength)));
      }, 0),
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => ({ title: r.d.entry.title, text: r.d.entry.body }));
};
