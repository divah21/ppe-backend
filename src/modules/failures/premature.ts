import { QueryTypes } from 'sequelize';
import type { AuthContext } from '../../core/auth';
import { sequelize } from '../../core/db';
import { filterSql, scopeOf } from '../../core/scope';
import type { PrematureQuery } from './schemas';

/** How each grouping names its rows; batches are per item, since batch numbers repeat across suppliers. */
const GROUPS: Record<PrematureQuery['groupBy'], { key: string; label: string }> = {
  item: { key: 'p.id::text', label: 'p.name' },
  batch: { key: `p.id::text || ':' || COALESCE(fr.batch_number, '')`, label: `p.name || ' · ' || COALESCE(fr.batch_number, 'no batch recorded')` },
  // The catalogue item's supplier as it is now
  supplier: { key: `LOWER(COALESCE(NULLIF(TRIM(p.supplier), ''), '-'))`, label: `COALESCE(NULLIF(TRIM(p.supplier), ''), 'Supplier not recorded')` },
  brand: { key: `LOWER(COALESCE(NULLIF(TRIM(fr.brand), ''), '-'))`, label: `COALESCE(NULLIF(TRIM(fr.brand), ''), 'Brand not recorded')` },
  section: { key: 'sec.id::text', label: `COALESCE(sec.name, 'No section')` },
  jobTitle: { key: 'j.id::text', label: `COALESCE(j.name, 'No job title')` },
  employee: { key: 'e.id::text', label: `concat_ws(' ', e."firstName", e."lastName", '(' || e."worksNumber" || ')')` },
};

type GroupRow = {
  key: string | null;
  label: string;
  failures: string;
  measured: string;
  premature: string;
  median_life: string | null;
  all_failures: string;
  all_measured: string;
  all_premature: string;
  people: string;
  sections: string;
  batches: string;
};

/**
 * Premature failures (before the PPE's expected life) grouped by item, batch, supplier, brand, section, job
 * title or employee, with how widely each group's failures are spread: a batch failing across many
 * people and sections points at the batch; one person failing across batches points at handling.
 */
export const prematureFailures = async (auth: AuthContext, q: PrematureQuery) => {
  const group = GROUPS[q.groupBy];
  const f = filterSql(scopeOf(auth), { departmentId: q.departmentId }, 'COALESCE(fr.section_id, e."sectionId")', 'sec.department_id');
  const rows = await sequelize.query<GroupRow>(
    `SELECT ${group.key} AS key, MIN(${group.label}) AS label,
            COUNT(*) AS failures,
            COUNT(fr.life_used_pct) AS measured,
            COUNT(*) FILTER (WHERE fr.premature) AS premature,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY fr.life_used_pct) AS median_life,
            COUNT(DISTINCT fr.employee_id) AS people,
            COUNT(DISTINCT COALESCE(fr.section_id, e."sectionId")) AS sections,
            COUNT(DISTINCT fr.batch_number) AS batches,
            SUM(COUNT(*)) OVER () AS all_failures,
            SUM(COUNT(fr.life_used_pct)) OVER () AS all_measured,
            SUM(COUNT(*) FILTER (WHERE fr.premature)) OVER () AS all_premature
       FROM failure_reports fr
       JOIN employees e ON e.id = fr.employee_id
       JOIN ppe_items p ON p.id = fr.ppe_item_id
       LEFT JOIN sections sec ON sec.id = COALESCE(fr.section_id, e."sectionId")
       LEFT JOIN job_titles j ON j.id = fr.job_title_id
      WHERE ${f.sql}
        AND fr.reported_date >= date_trunc('month', NOW()) - make_interval(months => :back)
      GROUP BY 1
      ORDER BY COUNT(*) FILTER (WHERE fr.premature) DESC, COUNT(*) DESC
      LIMIT 50`,
    { replacements: { ...f.replacements, back: q.months - 1 }, type: QueryTypes.SELECT }
  );
  const groups = rows.map((r) => {
    const measured = Number(r.measured);
    const premature = Number(r.premature);
    return {
      key: r.key,
      label: r.label,
      failures: Number(r.failures),
      measured,
      premature,
      prematureRate: measured ? Math.round((1000 * premature) / measured) / 10 : null,
      medianLifeUsedPct: r.median_life === null ? null : Math.round(Number(r.median_life) * 10) / 10,
      people: Number(r.people),
      sections: Number(r.sections),
      batches: Number(r.batches),
    };
  });
  const [first] = rows;
  const totals = {
    failures: Number(first?.all_failures ?? 0),
    measured: Number(first?.all_measured ?? 0),
    premature: Number(first?.all_premature ?? 0),
  };
  return { groupBy: q.groupBy, totals, groups };
};
