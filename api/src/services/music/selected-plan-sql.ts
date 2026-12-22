/**
 * `LEFT JOIN` the current plan a monitored edition selected.
 *
 * The SelectedAcquisitionPlans view joins two tables, and SQLite materializes
 * such a view in full, for every run, when it stands to the right of a
 * LEFT JOIN. Use the view for inner joins only.
 */
export function leftJoinSelectedPlanSql(edition: string, plan = "plan"): string {
  return `LEFT JOIN AcquisitionPlans ${plan}
          ON ${plan}.library_id = ${edition}.library_id
         AND ${plan}.edition_id = ${edition}.edition_id
         AND ${plan}.plan_key = ${edition}.preferred_plan_key
         AND ${plan}.state = 'current'`;
}
