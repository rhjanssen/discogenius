import { db, withSqliteWriteGate } from "../../database.js";
import { queueMonitoringCyclePass } from "../commands/scheduler.js";
import { CommandTrigger } from "../commands/command-trigger.js";

/**
 * A refresh is complete once the connected services were looked up. For a
 * service that is new here none is, so every artist is due again. Signing in
 * again to a service that already offered releases changes nothing.
 */
export async function lookUpArtistsAtNewProvider(providerId: string): Promise<void> {
  const known = db.prepare(`
    SELECT 1 FROM ProviderItems WHERE provider = ? AND entity_type = 'release' LIMIT 1
  `).get(providerId);
  if (known) return;
  await withSqliteWriteGate(() => {
    db.prepare("UPDATE LibraryArtists SET metadata_last_checked_at = NULL WHERE metadata_last_checked_at IS NOT NULL").run();
    queueMonitoringCyclePass({ trigger: CommandTrigger.Manual, includeRootScan: false });
  }, "provider:first-look");
}
