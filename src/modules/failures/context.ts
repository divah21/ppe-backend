import { sequelize } from '../../core/db';

const DAYS_PER_MONTH = 30.44;
// ppe_items.replacement_frequency is free text such as "12" or "12 months"
const ITEM_MONTHS = `NULLIF(regexp_replace(p.replacement_frequency::text, '\\D', '', 'g'), '')::int`;

/*
 * Records on a failure report how much of its expected life the PPE had used, and where it came
 * from as things stood when it failed. Expected life is the heavy-use frequency for a heavy-use job
 * title, else what the issue recorded, the job title's matrix, or the item's default. A trigger runs
 * it for every new report, v1 screens included; existing reports are filled in once at startup.
 */
/** Who supplied the failed PPE: the stock line it was issued from, else the catalogue item's supplier. Needs fr and p. */
export const SUPPLIER = `COALESCE(NULLIF(TRIM(fr.supplier), ''), NULLIF(TRIM(p.supplier), ''))`;

export const ensureFailureContext = async () => {
  await sequelize.query(`
    CREATE OR REPLACE FUNCTION ppe_failure_context(fid UUID) RETURNS void AS $$
      WITH ctx AS (
        SELECT f.id, a.issue_date, COALESCE(f.failure_date, f.reported_date) AS failed, s.batch_number, NULLIF(TRIM(s.supplier), '') AS supplier, e."jobTitleId" AS job_title_id, e."sectionId" AS section_id,
               COALESCE(j.heavy_use, FALSE) AS heavy_use,
               CASE WHEN COALESCE(j.heavy_use, FALSE)
                    THEN COALESCE(m.heavy_use_frequency, p.heavy_use_frequency, a.replacement_frequency, m.replacement_frequency, ${ITEM_MONTHS})
                    ELSE COALESCE(a.replacement_frequency, m.replacement_frequency, ${ITEM_MONTHS}) END AS months
          FROM failure_reports f
          JOIN employees e ON e.id = f.employee_id
          JOIN ppe_items p ON p.id = f.ppe_item_id
          LEFT JOIN allocations a ON a.id = f.allocation_id
          LEFT JOIN stocks s ON s.id = COALESCE(f.stock_id, a.stock_id)
          LEFT JOIN job_titles j ON j.id = e."jobTitleId"
          LEFT JOIN job_title_ppe_matrix m ON m."jobTitleId" = e."jobTitleId" AND m.ppe_item_id = f.ppe_item_id AND m.is_active IS NOT FALSE
         WHERE f.id = fid
      ), life AS (
        SELECT *, ROUND(months * ${DAYS_PER_MONTH})::int AS expected_days,
               -- GREATEST skips NULLs, so a report with no issue record would otherwise read as 0 days
               CASE WHEN issue_date IS NOT NULL THEN GREATEST(0, CAST(failed AS date) - CAST(issue_date AS date)) END AS days_in_use
          FROM ctx
      )
      UPDATE failure_reports f
         SET batch_number = l.batch_number, supplier = l.supplier, job_title_id = l.job_title_id, section_id = l.section_id, heavy_use = l.heavy_use,
             expected_days = l.expected_days, days_in_use = l.days_in_use,
             life_used_pct = CASE WHEN l.expected_days > 0 AND l.days_in_use IS NOT NULL THEN ROUND(100.0 * l.days_in_use / l.expected_days, 1) END,
             premature = CASE WHEN l.expected_days > 0 AND l.days_in_use IS NOT NULL THEN l.days_in_use < l.expected_days END,
             context_at = NOW()
        FROM life l
       WHERE f.id = l.id;
    $$ LANGUAGE sql;

    CREATE OR REPLACE FUNCTION ppe_failure_context_trigger() RETURNS trigger AS $$
    BEGIN
      PERFORM ppe_failure_context(NEW.id);
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS failure_reports_context ON failure_reports;
    -- Also when a report is linked to its issue or its date corrected afterwards
    CREATE TRIGGER failure_reports_context AFTER INSERT OR UPDATE OF allocation_id, failure_date, employee_id, ppe_item_id ON failure_reports
      FOR EACH ROW EXECUTE FUNCTION ppe_failure_context_trigger();
  `);
  await sequelize.query(`SELECT ppe_failure_context(id) FROM failure_reports WHERE context_at IS NULL`);
};
