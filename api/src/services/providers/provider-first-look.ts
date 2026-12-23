import { db, withSqliteWriteGate } from "../../database.js";
import { queueMonitoringCyclePass } from "../commands/scheduler.js";
import { CommandTrigger } from "../commands/command-trigger.js";

/**
 * A refresh is complete once everything it looks for was looked up. When there
 * is more to look for than last time, no artist is: each one is due again.
 */
export function lookUpEveryArtistAgain(): number {
  db.prepare("UPDATE LibraryArtists SET metadata_last_checked_at = NULL WHERE metadata_last_checked_at IS NOT NULL").run();
  return queueMonitoringCyclePass({ trigger: CommandTrigger.Manual, includeRootScan: false });
}

/** Signing in again to a service that already offered releases changes nothing. */
export async function lookUpArtistsAtNewProvider(providerId: string): Promise<void> {
  const known = db.prepare(`
    SELECT 1 FROM ProviderItems WHERE provider = ? AND entity_type = 'release' LIMIT 1
  `).get(providerId);
  if (known) return;
  await withSqliteWriteGate(lookUpEveryArtistAgain, "provider:first-look");
}
