import { randomUUID } from "node:crypto";
import { db } from "../../database.js";
import { getRuntimeControl, setRuntimeControl } from "../commands/runtime-control.js";

const PROVIDER_PRIORITY_REVISION_KEY = "acquisition_provider_priority_revision";

export function getPendingAcquisitionPlanningRevision(): string | null {
  return getRuntimeControl(PROVIDER_PRIORITY_REVISION_KEY)?.value.trim() || null;
}

/**
 * Record that acquisition plans should be rebuilt by the next curation pass.
 * Saving a preference must stay cheap even for a very large library.
 */
export function markAcquisitionPlanningStale(): string {
  const revision = randomUUID();
  setRuntimeControl(PROVIDER_PRIORITY_REVISION_KEY, revision);
  return revision;
}

/** Clear only the revision this curation run actually processed. */
export function clearAcquisitionPlanningRevision(revision: string): boolean {
  if (!revision) return false;
  return db.prepare(`
    DELETE FROM runtime_controls
    WHERE control_key = ? AND value = ?
  `).run(PROVIDER_PRIORITY_REVISION_KEY, revision).changes > 0;
}
