import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { CATEGORY_KEYS } from '../modules/settings/catalog';
import { sequelize } from './db';
import { logger } from './logger';

/*
 * Additive schema the v2 API owns. Idempotent; runs on every start.
 *
 * Allocations record the section and department they were issued under, so spend stays with the
 * department that incurred it after an employee moves. A trigger fills them on every insert, so
 * v1 code that creates allocations needs no change. Rows from before this existed are backfilled
 * once, when the columns are added, from the employee's section then (the best record available).
 */
export const ensureTransferSchema = () =>
  sequelize.transaction(async (t) => {
    const run = (sql: string) => sequelize.query(sql, { transaction: t });
    // Fail the start rather than hang behind a long-running query on allocations
    await run(`SET LOCAL lock_timeout = '15s'`);

    // ALTER and CREATE TRIGGER lock the whole table, so they run only the first time
    const [state] = await sequelize.query<{ columns: string; trigger: boolean }>(
      `SELECT (SELECT COUNT(*) FROM information_schema.columns
                WHERE table_name = 'allocations' AND column_name IN ('section_id', 'department_id')) AS columns,
              EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'allocations_issue_scope') AS trigger`,
      { type: QueryTypes.SELECT, transaction: t }
    );
    const firstRun = Number(state?.columns) < 2;
    if (firstRun) {
      await run(`
        ALTER TABLE allocations ADD COLUMN IF NOT EXISTS section_id UUID;
        ALTER TABLE allocations ADD COLUMN IF NOT EXISTS department_id UUID;
        UPDATE allocations a SET section_id = e."sectionId", department_id = s.department_id
          FROM employees e LEFT JOIN sections s ON s.id = e."sectionId"
         WHERE e.id = a.employee_id;
      `);
    }
    await run(`
      CREATE OR REPLACE FUNCTION ppe_allocation_issue_scope() RETURNS trigger AS $$
      BEGIN
        IF NEW.section_id IS NULL THEN
          SELECT e."sectionId" INTO NEW.section_id FROM employees e WHERE e.id = NEW.employee_id;
        END IF;
        -- Visitor issues have no employee: they count against the section that raised the request
        IF NEW.section_id IS NULL AND NEW.request_id IS NOT NULL THEN
          SELECT r.section_id, COALESCE(NEW.department_id, r.department_id) INTO NEW.section_id, NEW.department_id
            FROM requests r WHERE r.id = NEW.request_id;
        END IF;
        -- A visitor issued straight from a department store counts against the host
        IF NEW.section_id IS NULL AND NEW.department_id IS NULL AND NEW.visitor_id IS NOT NULL THEN
          SELECT v.section_id, v.department_id INTO NEW.section_id, NEW.department_id FROM visitors v WHERE v.id = NEW.visitor_id;
        END IF;
        IF NEW.department_id IS NULL THEN
          SELECT s.department_id INTO NEW.department_id FROM sections s WHERE s.id = NEW.section_id;
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
    `);
    if (!state?.trigger) {
      await run(`
        CREATE TRIGGER allocations_issue_scope BEFORE INSERT ON allocations
          FOR EACH ROW EXECUTE PROCEDURE ppe_allocation_issue_scope();
      `);
    }
    // Visitor requests name the person, who has no employee record
    const [visitor] = await sequelize.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_name = 'requests' AND column_name = 'visitor_name'`,
      { type: QueryTypes.SELECT, transaction: t }
    );
    if (Number(visitor?.n) === 0) {
      await run(`ALTER TABLE requests ADD COLUMN IF NOT EXISTS visitor_name VARCHAR(120), ADD COLUMN IF NOT EXISTS visitor_company VARCHAR(120)`);
    }
    await run(`
      CREATE TABLE IF NOT EXISTS employee_transfers (
        id UUID PRIMARY KEY,
        employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        from_section_id UUID,
        to_section_id UUID,
        from_department_id UUID,
        to_department_id UUID,
        from_job_title_id UUID,
        to_job_title_id UUID,
        from_cost_center_id UUID,
        to_cost_center_id UUID,
        requests_restarted INTEGER NOT NULL DEFAULT 0,
        accounts_moved INTEGER NOT NULL DEFAULT 0,
        changed_by_id UUID,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS employee_transfers_employee_idx ON employee_transfers (employee_id, changed_at DESC);
    `);
  });

/**
 * Lets the settings table hold every category in the v2 catalog. Older installs store the
 * category as a Postgres enum, which needs each new category added once.
 */
/**
 * Adds labels missing from a Postgres enum type (Sequelize ENUM columns on older installs). Does
 * nothing when the type does not exist, e.g. the column is plain text.
 */
const ensureEnumValues = async (type: string, values: readonly string[]) => {
  const known = await sequelize.query<{ label: string }>(
    `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = :type`,
    { type: QueryTypes.SELECT, replacements: { type } }
  );
  if (known.length === 0) return;
  const have = new Set(known.map((k) => k.label));
  for (const value of values.filter((v) => !have.has(v))) {
    try {
      // A plain statement, not a DO block: Postgres before 12 refuses ADD VALUE inside one
      await sequelize.query(`ALTER TYPE "${type}" ADD VALUE IF NOT EXISTS ${sequelize.escape(value)}`);
    } catch (err) {
      // Never stop the API starting: only writes of that value fail until a DBA adds it
      logger.warn({ err, type, value }, 'Could not add an enum value; run the ALTER TYPE as the type owner');
    }
  }
};

export const ensureEnumLabels = async () => {
  await ensureEnumValues('enum_settings_category', CATEGORY_KEYS);
  // Held items a move made unnecessary; kept for history, out of renewals and compliance
  await ensureEnumValues('enum_allocations_status', ['not-required']);
  // Held by someone who left: closed with the employee, kept for their transcript
  await ensureEnumValues('enum_allocations_status', ['closed-on-exit']);
};

/*
 * Stock locations and the movements ledger. A trigger on stocks writes one ledger row for every
 * quantity change, whichever code made it (v1 routes included). The code making the change labels
 * it through the transaction setting ppe.movement (helpers/stock_helper.js); unlabelled changes
 * are recorded as receipts, adjustments or write-offs. Every existing line belongs to Main Stores.
 */
export const ensureStockLedger = () =>
  sequelize.transaction(async (t) => {
    const run = (sql: string, replacements?: Record<string, unknown>) => sequelize.query(sql, { transaction: t, replacements });
    await run(`SET LOCAL lock_timeout = '15s'`);
    const [state] = await sequelize.query<{ ledger: boolean; column: boolean; trigger: boolean }>(
      `SELECT to_regclass('stock_movements') IS NOT NULL AS ledger,
              EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = current_schema() AND table_name = 'stocks' AND column_name = 'location_id') AS column,
              EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'stocks'::regclass AND tgname = 'stocks_movement') AS trigger`,
      { type: QueryTypes.SELECT, transaction: t }
    );

    await run(`
      CREATE TABLE IF NOT EXISTS stock_locations (
        id UUID PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        type VARCHAR(20) NOT NULL,
        department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS stock_locations_one_main ON stock_locations (type) WHERE type = 'MAIN';
      CREATE UNIQUE INDEX IF NOT EXISTS stock_locations_department ON stock_locations (department_id) WHERE type = 'DEPARTMENT';
    `);
    await run(
      `INSERT INTO stock_locations (id, name, type) SELECT :id, 'Main Stores', 'MAIN'
        WHERE NOT EXISTS (SELECT 1 FROM stock_locations WHERE type = 'MAIN')`,
      { id: randomUUID() }
    );
    await run(`
      CREATE OR REPLACE FUNCTION ppe_main_location() RETURNS UUID AS $$
        SELECT id FROM stock_locations WHERE type = 'MAIN' LIMIT 1
      $$ LANGUAGE sql STABLE;
    `);
    if (!state?.column) {
      await run(`
        ALTER TABLE stocks ADD COLUMN location_id UUID REFERENCES stock_locations(id);
        UPDATE stocks SET location_id = ppe_main_location();
        ALTER TABLE stocks ALTER COLUMN location_id SET DEFAULT ppe_main_location();
        CREATE INDEX IF NOT EXISTS stocks_location_idx ON stocks (location_id);
      `);
    }

    await run(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id BIGSERIAL PRIMARY KEY,
        stock_id UUID,
        ppe_item_id UUID,
        size VARCHAR(50),
        location_id UUID,
        type VARCHAR(20) NOT NULL,
        quantity INTEGER NOT NULL,
        balance INTEGER,
        unit_cost NUMERIC(12, 6),
        request_id UUID,
        allocation_id UUID,
        failure_id UUID,
        user_id UUID,
        reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS stock_movements_line_time_idx ON stock_movements (stock_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS stock_movements_at_idx ON stock_movements (created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS stock_movements_item_time_idx ON stock_movements (ppe_item_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS stock_movements_user_time_idx ON stock_movements (user_id, created_at DESC, id DESC);
    `);
    await run(`
      CREATE OR REPLACE FUNCTION ppe_stock_movement() RETURNS trigger AS $$
      DECLARE
        ctx JSONB := NULLIF(current_setting('ppe.movement', true), '')::jsonb;
        line stocks%ROWTYPE;
        change INTEGER;
      BEGIN
        IF TG_OP = 'DELETE' THEN line := OLD; change := -OLD.quantity;
        ELSIF TG_OP = 'INSERT' THEN line := NEW; change := NEW.quantity;
        ELSE line := NEW; change := NEW.quantity - OLD.quantity;
        END IF;
        IF COALESCE(change, 0) = 0 THEN RETURN NULL; END IF;
        INSERT INTO stock_movements
          (stock_id, ppe_item_id, size, location_id, type, quantity, balance, unit_cost,
           request_id, allocation_id, failure_id, user_id, reason)
        VALUES
          (line.id, line.ppe_item_id, line.size, line.location_id,
           COALESCE(ctx->>'type', CASE TG_OP WHEN 'INSERT' THEN 'RECEIPT' WHEN 'DELETE' THEN 'WRITE_OFF' ELSE 'ADJUST' END),
           change, CASE WHEN TG_OP = 'DELETE' THEN 0 ELSE NEW.quantity END,
           COALESCE(NULLIF(line.unit_price_u_s_d, 0), line.unit_cost),
           (ctx->>'requestId')::uuid, (ctx->>'allocationId')::uuid, (ctx->>'failureId')::uuid,
           COALESCE((ctx->>'userId')::uuid, NULLIF(current_setting('ppe.actor', true), '')::uuid), ctx->>'reason');
        -- One label per change, so a later unlabelled change in the transaction is not mislabelled
        PERFORM set_config('ppe.movement', '', true);
        RETURN NULL;
      END $$ LANGUAGE plpgsql;
    `);
    if (!state?.trigger) {
      await run(`
        CREATE TRIGGER stocks_movement AFTER INSERT OR UPDATE OF quantity OR DELETE ON stocks
          FOR EACH ROW EXECUTE PROCEDURE ppe_stock_movement();
      `);
    }

    // First run: carry over the history the old movements view pieced together, then open each line
    if (!state?.ledger) {
      await run(`
        INSERT INTO stock_movements (stock_id, ppe_item_id, size, location_id, type, quantity, user_id, reason, created_at)
        SELECT s.id, s.ppe_item_id, s.size, s.location_id,
               CASE WHEN l.action = 'STOCK_ADJUST' OR d.change < 0 THEN 'ADJUST' ELSE 'RECEIPT' END,
               d.change, l.user_id, COALESCE(l.meta->>'reason', l.changes->>'reason'), l.created_at
          FROM audit_logs l
          JOIN stocks s ON s.id = l.entity_id
          CROSS JOIN LATERAL (SELECT COALESCE(l.meta->>'delta', l.meta->>'quantity', l.changes->>'delta', l.changes->>'quantity') AS raw) r
          CROSS JOIN LATERAL (SELECT CASE WHEN r.raw ~ '^-?[0-9]+(\\.0+)?$' THEN r.raw::numeric::int END AS change) d
         WHERE l.entity_type = 'Stock' AND l.action IN ('STOCK_CREATE', 'STOCK_TOPUP', 'STOCK_ADJUST', 'STOCK_IMPORT')
           AND d.change <> 0;
        INSERT INTO stock_movements (stock_id, ppe_item_id, size, location_id, type, quantity, request_id, allocation_id, user_id, created_at)
        SELECT s.id, s.ppe_item_id, s.size, s.location_id, 'ISSUE', -a.quantity, a.request_id, a.id, a.issued_by_id, a.created_at
          FROM allocations a JOIN stocks s ON s.id = a.stock_id
         WHERE a.quantity > 0;
        -- Returns put back on the shelf (good or fair); the condition was only ever kept in the notes
        INSERT INTO stock_movements (stock_id, ppe_item_id, size, location_id, type, quantity, allocation_id, reason, created_at)
        SELECT s.id, s.ppe_item_id, s.size, s.location_id, 'RETURN', a.quantity, a.id, 'Returned before the ledger started', a.updated_at
          FROM allocations a JOIN stocks s ON s.id = a.stock_id
         WHERE a.status = 'returned' AND a.quantity > 0 AND a.notes ~* 'in (good|fair) condition';
        INSERT INTO stock_movements (stock_id, ppe_item_id, size, location_id, type, quantity, balance, unit_cost, reason)
        SELECT id, ppe_item_id, size, location_id, 'OPENING', 0, quantity,
               COALESCE(NULLIF(unit_price_u_s_d, 0), unit_cost), 'Balance when the ledger started'
          FROM stocks;
      `);
    }
  });

/** Runs DDL that adds a column, once: skipped when the column already exists. */
const addColumnOnce = (table: string, column: string, sql: string) =>
  sequelize.transaction(async (t) => {
    await sequelize.query(`SET LOCAL lock_timeout = '15s'`, { transaction: t });
    const [state] = await sequelize.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = :table AND column_name = :column`,
      { replacements: { table, column }, type: QueryTypes.SELECT, transaction: t }
    );
    if (Number(state?.n) === 0) await sequelize.query(sql, { transaction: t });
  });

/*
 * Employment status beside isActive (which most queries read and which stays in step):
 * ACTIVE, SUSPENDED (deactivated, may return) or EXITED (left, with date and reason).
 * v1 deactivation meant the person had left (confirmed with the client), so those employees are
 * archived as EXITED and their held PPE closed; a TERMINATED contract gives the reason.
 */
export const ensureEmployeeLifecycle = () =>
  addColumnOnce(
    'employees',
    'employmentStatus',
    `ALTER TABLE employees
       ADD COLUMN "employmentStatus" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
       ADD COLUMN "exitDate" DATE,
       ADD COLUMN "exitReason" VARCHAR(30),
       ADD COLUMN "exitNote" TEXT,
       ADD COLUMN "exitedById" UUID;
     UPDATE employees SET "employmentStatus" = 'EXITED',
                          "exitReason" = CASE WHEN upper("contractType") = 'TERMINATED' THEN 'contract-ended' ELSE 'other' END,
                          "exitNote" = 'Deactivated in the previous system'
      WHERE "isActive" = FALSE;
     UPDATE allocations a SET status = 'closed-on-exit'
       FROM employees e
      WHERE e.id = a.employee_id AND e."employmentStatus" = 'EXITED' AND a.status IN ('active', 'expired');`
  );

/**
 * Links a replacement to the failure report it replaced, for the transcript. Older replacements
 * only named the report in their notes ("Failure Report #ab12cd34"), so they are matched from that once.
 */
export const ensureFailureLink = () =>
  addColumnOnce(
    'allocations',
    'failure_report_id',
    `ALTER TABLE allocations ADD COLUMN failure_report_id UUID REFERENCES failure_reports(id) ON DELETE SET NULL;
     UPDATE allocations a SET failure_report_id = f.id
       FROM failure_reports f
      WHERE a.allocation_type = 'replacement' AND a.notes ~ 'Replacement due to .* - Failure Report #[0-9a-fA-F]{8}'
        AND a.employee_id = f.employee_id
        AND lower(substring(a.notes FROM 'Failure Report #([0-9a-fA-F]{8})')) = lower(left(f.id::text, 8));`
  );

/*
 * Flexible issue: alternatives Stores may offer for an item, what was asked for when something
 * else was issued (and why), and lines Stores marked as back-ordered.
 */
export const ensureFlexibleIssue = async () => {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS ppe_item_alternatives (
      id UUID PRIMARY KEY,
      ppe_item_id UUID NOT NULL REFERENCES ppe_items(id) ON DELETE CASCADE,
      alternative_item_id UUID NOT NULL REFERENCES ppe_items(id) ON DELETE CASCADE,
      note VARCHAR(200),
      priority INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (ppe_item_id, alternative_item_id)
    );
  `);
  await addColumnOnce(
    'allocations',
    'substitution_reason',
    `ALTER TABLE allocations
       ADD COLUMN substitution_reason VARCHAR(30),
       ADD COLUMN requested_ppe_item_id UUID,
       ADD COLUMN requested_size VARCHAR(50);`
  );
  await addColumnOnce(
    'request_items',
    'back_ordered',
    `ALTER TABLE request_items ADD COLUMN back_ordered BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN back_order_note VARCHAR(500);`
  );
};

/*
 * Department stores: stock a department holds after Stores transfers it, kept apart from the main
 * `stocks` table so every Main Stores screen and report is unchanged. Its changes go to the same
 * ledger. A department request (kind DEPARTMENT) names the store it fills; an issue from a
 * department store links the allocation to the line it came from.
 */
export const ensureDepartmentStores = () =>
  sequelize.transaction(async (t) => {
    const run = (sql: string) => sequelize.query(sql, { transaction: t });
    await run(`SET LOCAL lock_timeout = '15s'`);
    const [state] = await sequelize.query<{ trigger: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                       WHERE c.relname = 'department_stocks' AND t.tgname = 'department_stocks_movement') AS trigger`,
      { type: QueryTypes.SELECT, transaction: t }
    );
    await run(`
      CREATE TABLE IF NOT EXISTS department_stocks (
        id UUID PRIMARY KEY,
        location_id UUID NOT NULL REFERENCES stock_locations(id),
        ppe_item_id UUID NOT NULL REFERENCES ppe_items(id),
        size VARCHAR(50),
        color VARCHAR(50),
        gender VARCHAR(20),
        unit_cost NUMERIC(12, 6),
        quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS department_stocks_variant ON department_stocks
        (location_id, ppe_item_id, LOWER(COALESCE(size, '')), LOWER(COALESCE(color, '')), LOWER(COALESCE(gender, '')));
      -- At or below its minimum a line raises the daily low-stock alert; no minimum, no alert
      ALTER TABLE department_stocks ADD COLUMN IF NOT EXISTS min_level INTEGER CHECK (min_level >= 0);
      ALTER TABLE requests ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'INDIVIDUAL';
      ALTER TABLE requests ADD COLUMN IF NOT EXISTS target_location_id UUID REFERENCES stock_locations(id);
      ALTER TABLE allocations ADD COLUMN IF NOT EXISTS department_stock_id UUID REFERENCES department_stocks(id) ON DELETE SET NULL;
      CREATE OR REPLACE FUNCTION ppe_department_stock_movement() RETURNS trigger AS $$
      DECLARE
        ctx JSONB := NULLIF(current_setting('ppe.movement', true), '')::jsonb;
        line department_stocks%ROWTYPE;
        change INTEGER;
      BEGIN
        IF TG_OP = 'DELETE' THEN line := OLD; change := -OLD.quantity;
        ELSIF TG_OP = 'INSERT' THEN line := NEW; change := NEW.quantity;
        ELSE line := NEW; change := NEW.quantity - OLD.quantity;
        END IF;
        IF COALESCE(change, 0) = 0 THEN RETURN NULL; END IF;
        INSERT INTO stock_movements
          (stock_id, ppe_item_id, size, location_id, type, quantity, balance, unit_cost,
           request_id, allocation_id, failure_id, user_id, reason)
        VALUES
          (line.id, line.ppe_item_id, line.size, line.location_id,
           COALESCE(ctx->>'type', CASE WHEN change > 0 THEN 'TRANSFER' ELSE 'ADJUST' END),
           change, CASE WHEN TG_OP = 'DELETE' THEN 0 ELSE NEW.quantity END, line.unit_cost,
           (ctx->>'requestId')::uuid, (ctx->>'allocationId')::uuid, (ctx->>'failureId')::uuid,
           COALESCE((ctx->>'userId')::uuid, NULLIF(current_setting('ppe.actor', true), '')::uuid), ctx->>'reason');
        PERFORM set_config('ppe.movement', '', true);
        RETURN NULL;
      END $$ LANGUAGE plpgsql;
    `);
    if (!state?.trigger) {
      await run(`
        CREATE TRIGGER department_stocks_movement AFTER INSERT OR UPDATE OF quantity OR DELETE ON department_stocks
          FOR EACH ROW EXECUTE PROCEDURE ppe_department_stock_movement();
      `);
    }
  });

/*
 * Visitors: who they are and whom they visit, so PPE issued to them is reported apart from
 * employees and can be marked returned. Their requests and allocations link back to them.
 */
export const ensureVisitors = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS visitors (
      id UUID PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      company VARCHAR(120),
      id_number VARCHAR(60),
      department_id UUID REFERENCES departments(id),
      section_id UUID REFERENCES sections(id),
      visit_date DATE NOT NULL DEFAULT CURRENT_DATE,
      created_by_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS visitors_department_idx ON visitors (department_id, created_at DESC);
    ALTER TABLE requests ADD COLUMN IF NOT EXISTS visitor_id UUID REFERENCES visitors(id) ON DELETE SET NULL;
    ALTER TABLE allocations ADD COLUMN IF NOT EXISTS visitor_id UUID REFERENCES visitors(id) ON DELETE SET NULL;
    -- Stores' notes when issuing, kept apart from the Stores approval comment
    ALTER TABLE requests ADD COLUMN IF NOT EXISTS fulfil_note TEXT;
    CREATE INDEX IF NOT EXISTS allocations_visitor_idx ON allocations (visitor_id) WHERE visitor_id IS NOT NULL;
  `);

/* In-app notices: one row per person, kept after reading so the page shows the history. */
export const ensureNotifications = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type VARCHAR(40) NOT NULL,
      title VARCHAR(200) NOT NULL,
      body VARCHAR(1000),
      link VARCHAR(300),
      entity_type VARCHAR(40),
      entity_id UUID,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS notifications_unread_entity_idx ON notifications (entity_id, type) WHERE read_at IS NULL;
  `);

/** Email kinds a user has switched off for themselves; the site-wide email settings still apply first. */
export const ensureEmailMutes = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS email_mutes (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind VARCHAR(40) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, kind)
    );
  `);

/*
 * Premature failure analysis: each report keeps how much of its expected life the PPE had used,
 * and where it came from (batch, job title, section) as it stood when it failed. Stock lines can be
 * quarantined, which stops every issue from them until released.
 */
export const ensureFailureAnalysis = () =>
  sequelize.query(`
    ALTER TABLE failure_reports
      ADD COLUMN IF NOT EXISTS expected_days INTEGER,
      ADD COLUMN IF NOT EXISTS days_in_use INTEGER,
      ADD COLUMN IF NOT EXISTS life_used_pct NUMERIC(7,1),
      ADD COLUMN IF NOT EXISTS premature BOOLEAN,
      ADD COLUMN IF NOT EXISTS batch_number VARCHAR(100),
      ADD COLUMN IF NOT EXISTS supplier VARCHAR(255),
      ADD COLUMN IF NOT EXISTS job_title_id UUID,
      ADD COLUMN IF NOT EXISTS section_id UUID,
      ADD COLUMN IF NOT EXISTS heavy_use BOOLEAN,
      ADD COLUMN IF NOT EXISTS suspected_cause VARCHAR(30),
      ADD COLUMN IF NOT EXISTS confirmed_cause VARCHAR(30),
      ADD COLUMN IF NOT EXISTS context_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS failure_reports_premature_idx ON failure_reports (premature, failure_date);
    ALTER TABLE job_titles ADD COLUMN IF NOT EXISTS heavy_use BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE stocks
      ADD COLUMN IF NOT EXISTS quarantined BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS quarantine_reason VARCHAR(500),
      ADD COLUMN IF NOT EXISTS supplier VARCHAR(255);
  `);

/** Patterns the nightly rules find, and what SHEQ decided about each */
export const ensureAnomalies = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS anomaly_flags (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      rule VARCHAR(50) NOT NULL,
      fingerprint VARCHAR(300) NOT NULL UNIQUE,
      severity VARCHAR(10) NOT NULL,
      title VARCHAR(300) NOT NULL,
      detail TEXT,
      suggested_cause VARCHAR(50),
      evidence JSONB NOT NULL DEFAULT '{}',
      employee_id UUID,
      user_id UUID,
      ppe_item_id UUID,
      section_id UUID,
      department_id UUID,
      job_title_id UUID,
      batch_number VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'open',
      decision VARCHAR(30),
      decision_note TEXT,
      decided_by_id UUID,
      decided_at TIMESTAMPTZ,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS anomaly_flags_status_idx ON anomaly_flags (status, last_seen_at DESC);
  `);

/** Who may use the AI assistant, what it has cost each month, and the reports it wrote */
export const ensureAi = () =>
  sequelize.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS ai_usage (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      kind VARCHAR(20) NOT NULL,
      model VARCHAR(60) NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ai_usage_user_month_idx ON ai_usage (user_id, created_at);
    CREATE INDEX IF NOT EXISTS ai_usage_month_idx ON ai_usage (created_at);
    CREATE TABLE IF NOT EXISTS ai_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      template VARCHAR(40) NOT NULL,
      title VARCHAR(200) NOT NULL,
      period_from DATE,
      period_to DATE,
      status VARCHAR(10) NOT NULL DEFAULT 'writing',
      error TEXT,
      markdown TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ai_reports_user_idx ON ai_reports (user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title VARCHAR(120) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS ai_conversations_user_idx ON ai_conversations (user_id, updated_at DESC) WHERE deleted_at IS NULL;
    CREATE TABLE IF NOT EXISTS ai_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      -- Keeps a question before its answer, which share a timestamp
      seq BIGINT GENERATED ALWAYS AS IDENTITY,
      conversation_id UUID NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
      role VARCHAR(10) NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      steps JSONB NOT NULL DEFAULT '[]',
      sources JSONB NOT NULL DEFAULT '[]',
      model VARCHAR(80),
      complete BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ai_messages_conversation_idx ON ai_messages (conversation_id, seq);
    -- Searching your own chats by what was asked
    CREATE INDEX IF NOT EXISTS ai_messages_text_idx ON ai_messages USING GIN (to_tsvector('english', content)) WHERE role = 'user';
  `);

/** Personal access tokens for MCP clients; only a hash is kept */
export const ensureMcpTokens = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      name VARCHAR(80) NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      prefix VARCHAR(16) NOT NULL,
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS mcp_tokens_user_idx ON mcp_tokens (user_id, created_at DESC);
  `);

/*
 * A move into another department waits for that department's HOD, or an admin, to accept it.
 * One pending move per employee.
 */
export const ensureMoveRequests = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS move_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      from_section_id UUID REFERENCES sections(id) ON DELETE SET NULL,
      to_section_id UUID NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
      -- Kept with the request so the right HOD decides even if the section later changes department
      to_department_id UUID REFERENCES departments(id) ON DELETE CASCADE,
      to_job_title_id UUID REFERENCES job_titles(id) ON DELETE SET NULL,
      note TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      requested_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
      decided_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
      decided_at TIMESTAMPTZ,
      decision_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS move_requests_one_pending ON move_requests (employee_id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS move_requests_department_idx ON move_requests (to_department_id, status);
  `);

/*
 * Branded reports: the logo lives here rather than in settings because settings hold short text.
 * AI reports keep their finished document so downloads and the web preview match exactly.
 */
export const ensureReporting = () =>
  sequelize.query(`
    CREATE TABLE IF NOT EXISTS site_assets (
      key VARCHAR(40) PRIMARY KEY,
      content_type VARCHAR(40) NOT NULL,
      data BYTEA NOT NULL,
      updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE ai_reports ADD COLUMN IF NOT EXISTS doc JSONB;

    CREATE TABLE IF NOT EXISTS ai_prompts (
      key VARCHAR(60) NOT NULL,
      version INTEGER NOT NULL,
      content TEXT NOT NULL,
      note VARCHAR(300),
      status VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      activated_by UUID REFERENCES users(id) ON DELETE SET NULL,
      activated_at TIMESTAMPTZ,
      PRIMARY KEY (key, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ai_prompts_one_active ON ai_prompts (key) WHERE status = 'active';
    -- Which prompt versions wrote each answer and report, e.g. {"chat.system": 3}
    ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS prompt_versions JSONB;
    ALTER TABLE ai_reports ADD COLUMN IF NOT EXISTS prompt_versions JSONB;
  `);
