import { setTimeout as sleep } from "node:timers/promises";
import { db, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { runRead } from "../database/read-workers.js";
import {
  ProviderReleaseIngestionService,
  type StoredReplayPlan,
} from "../providers/provider-release-ingestion-service.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "./provider-track-matcher.js";
import {
  ACQUISITION_PLANNER_VERSION,
  getAcquisitionProviderPriority,
  previewEditionPolicyHashes,
  replanMonitoredEditions,
  type MonitoredEditionRef,
} from "./acquisition-planning-service.js";
import {
  AcquisitionPlanInUseError,
  assertAcquisitionPlansQuiescent,
} from "./acquisition-plan-ownership.js";

const COMPLETED_VERSION_KEY = "matcher_replay.completed_version";
const IN_USE_RETRY_MS = 60_000;

let started = false;

const STALE_MATCH_SQL = `
  track_match.decision_source = 'automatic'
  AND track_match.matcher_version < ${PROVIDER_TRACK_MATCHER_VERSION}
`;

const STALE_RELEASES_SQL = {
  /** Monitored editions come first, so Download Missing converges before the rest of the catalogue. */
  LibraryEditions: `
    SELECT edition_match.provider_edition_item_id
    FROM LibraryEditions monitored
    JOIN ProviderEditionMatches edition_match
      ON edition_match.edition_id = monitored.edition_id
     AND edition_match.match_state = 'accepted'
    WHERE monitored.id > ? AND monitored.id <= ?
      AND EXISTS (
        SELECT 1 FROM ProviderTrackMatches track_match
        WHERE track_match.provider_edition_match_id = edition_match.id
          AND ${STALE_MATCH_SQL}
      )`,
  ProviderTrackMatches: `
    SELECT edition_match.provider_edition_item_id
    FROM ProviderTrackMatches track_match
    JOIN ProviderEditionMatches edition_match
      ON edition_match.id = track_match.provider_edition_match_id
    WHERE track_match.id > ? AND track_match.id <= ?
      AND ${STALE_MATCH_SQL}`,
};
const STALE_RELEASE_WALKS = [["LibraryEditions", 10], ["ProviderTrackMatches", 1_000]] as const;

/** One window of the walk below: short enough to share a read worker with the pages people open. */
export function readStaleReleases(table: keyof typeof STALE_RELEASES_SQL, after: number, to: number): number[] {
  return db.prepare(STALE_RELEASES_SQL[table]).pluck().all(after, to) as number[];
}

/** Provider releases with automatic matches older than the current matcher. */
export async function* staleReleaseIds(): AsyncGenerator<number> {
  const seen = new Set<number>();
  for (const [table, window] of STALE_RELEASE_WALKS) {
    const last = (db.prepare(`SELECT MAX(id) FROM ${table}`).pluck().get() as number | null) ?? 0;
    for (let after = 0; after < last; after += window) {
      for (const id of await runRead("staleReleases", table, after, after + window)) {
        if (seen.has(id)) continue;
        seen.add(id);
        yield id;
      }
    }
  }
}

function acquisitionPlanIdsTouchedByRelease(releaseItemId: number): number[] {
  return (db.prepare(`
    SELECT plan.id AS id
    FROM AcquisitionPlans plan
    JOIN LibraryEditions monitored
      ON monitored.library_id = plan.library_id
     AND monitored.edition_id = plan.edition_id
    JOIN ProviderEditionMatches edition_match
      ON edition_match.edition_id = plan.edition_id
     AND edition_match.provider_edition_item_id = ?
    UNION
    SELECT source.plan_id AS id
    FROM AcquisitionPlanSources source
    JOIN ProviderEditionMatches edition_match
      ON edition_match.id = source.provider_edition_match_id
    WHERE edition_match.provider_edition_item_id = ?
    UNION
    SELECT plan_track.plan_id AS id
    FROM AcquisitionPlanTracks plan_track
    JOIN ProviderTrackMatches track_match
      ON track_match.id = plan_track.provider_track_match_id
    JOIN ProviderEditionMatches edition_match
      ON edition_match.id = track_match.provider_edition_match_id
    WHERE edition_match.provider_edition_item_id = ?
  `).all(releaseItemId, releaseItemId, releaseItemId) as Array<{ id: number }>)
    .map((row) => row.id);
}

function monitoredEditionsForReplay(releaseItemId: number): MonitoredEditionRef[] {
  return db.prepare(`
    SELECT DISTINCT library_edition.library_id AS libraryId,
      library_edition.edition_id AS editionId
    FROM LibraryEditions library_edition
    JOIN ProviderEditionMatches edition_match
      ON edition_match.edition_id = library_edition.edition_id
    WHERE edition_match.provider_edition_item_id = ?
  `).all(releaseItemId) as MonitoredEditionRef[];
}

function plansAcceptHash(libraryId: number, editionId: number, hashBefore: string): boolean {
  const summary = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN planner_version = ? AND policy_hash = ? AND state = 'current' THEN 1 ELSE 0 END) AS matching
    FROM AcquisitionPlans
    WHERE library_id = ? AND edition_id = ?
  `).get(ACQUISITION_PLANNER_VERSION, hashBefore, libraryId, editionId) as {
    total: number;
    matching: number | null;
  };
  if (!summary || summary.total === 0) return true;
  return Number(summary.matching ?? 0) === summary.total;
}

/**
 * One release, one transaction. An in-use plan throws before any write so the
 * caller can defer that release without rolling back its neighbours.
 * Unchanged assignments bump `matcher_version` and the plan hash only.
 */
async function commitReplayRelease(
  service: ProviderReleaseIngestionService,
  plan: StoredReplayPlan,
): Promise<void> {
  const unchanged = service.storedReplayAssignmentsUnchanged(plan);
  const bumpedIds = unchanged ? service.staleAutomaticMatchIds(plan) : [];
  const bumped = new Set(bumpedIds);
  const providerPriority = unchanged ? getAcquisitionProviderPriority() : [];
  const previews = unchanged
    ? monitoredEditionsForReplay(plan.providerEditionItemId).map((edition) => ({
      edition,
      preview: previewEditionPolicyHashes(db, {
        libraryId: edition.libraryId,
        editionId: edition.editionId,
        providerPriority,
        bumpedTrackMatchIds: bumped,
        nextMatcherVersion: plan.matcherVersion,
      }),
    }))
    : null;
  const fastPathReady = previews != null && previews.every((entry) => entry.preview != null);

  await withSqliteWriteGate(() => {
    const run = db.transaction(() => {
      assertAcquisitionPlansQuiescent(db, acquisitionPlanIdsTouchedByRelease(plan.providerEditionItemId));
      const stillUnchanged = service.storedReplayAssignmentsUnchanged(plan);
      const insideIds = stillUnchanged ? service.staleAutomaticMatchIds(plan) : [];
      const sameIds = insideIds.length === bumpedIds.length
        && insideIds.every((id, index) => id === bumpedIds[index]);
      const hashesMatch = fastPathReady && previews != null && previews.every((entry) =>
        entry.preview != null
        && plansAcceptHash(entry.edition.libraryId, entry.edition.editionId, entry.preview.hashBefore),
      );
      if (stillUnchanged && sameIds && hashesMatch && previews) {
        service.bumpStoredReplayVersion(plan);
        const updateHash = db.prepare(`
          UPDATE AcquisitionPlans
          SET policy_hash = ?, updated_at = CURRENT_TIMESTAMP
          WHERE library_id = ? AND edition_id = ? AND state = 'current'
        `);
        for (const entry of previews) {
          if (!entry.preview || entry.preview.hashBefore === entry.preview.hashAfter) continue;
          const existing = db.prepare(`
            SELECT COUNT(*) AS n FROM AcquisitionPlans
            WHERE library_id = ? AND edition_id = ?
          `).get(entry.edition.libraryId, entry.edition.editionId) as { n: number };
          if (existing.n === 0) continue;
          updateHash.run(entry.preview.hashAfter, entry.edition.libraryId, entry.edition.editionId);
        }
        return;
      }
      const committed = service.commitStoredReplay(plan);
      replanMonitoredEditions(db, committed.replan);
    });
    run();
  }, "matcher-replay:release");
}

/**
 * Replay the stored automatic matches of these provider releases at the current
 * matcher version. A release whose plan is owned by a download is returned for
 * a later attempt; one that fails is logged and left to its artist's refresh.
 */
export async function replayReleases(
  releaseIds: Iterable<number> | AsyncIterable<number>,
  options?: { isCancelled?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): Promise<{ replayed: number; inUse: number[] }> {
  const service = new ProviderReleaseIngestionService(db);
  const inUse: number[] = [];
  let replayed = 0;
  for await (const releaseId of releaseIds) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    await (options?.yieldToEventLoop ?? yieldToEventLoop)();
    try {
      const plan = service.prepareStoredReplay(releaseId);
      if (!plan) continue;
      await commitReplayRelease(service, plan);
      replayed += 1;
    } catch (error) {
      if (error instanceof AcquisitionPlanInUseError) inUse.push(releaseId);
      else console.warn(`[matcher-replay] provider release ${releaseId} failed:`, error);
    }
  }
  return { replayed, inUse };
}

function completed(key: string, value: string): boolean {
  return db.prepare("SELECT value FROM config WHERE key = ?").pluck().get(key) === value;
}

async function complete(key: string, value: string, description: string): Promise<void> {
  await withSqliteWriteGate(() => db.prepare(`
    INSERT INTO config (key, value, description) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(key, value, description), "matcher-replay:completed");
}

async function replayUntilDone(releaseIds: AsyncIterable<number>, inUseRetryMs: number): Promise<number> {
  let { replayed, inUse } = await replayReleases(releaseIds);
  while (inUse.length > 0) {
    await sleep(inUseRetryMs);
    const retry = await replayReleases(inUse);
    replayed += retry.replayed;
    inUse = retry.inUse;
  }
  return replayed;
}

/** Provider releases matched to a release they only imitate, with those matches marked for the replay to drop. */
async function* imitatingReleaseIds(
  options?: { isCancelled?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): AsyncGenerator<number> {
  const last = (db.prepare("SELECT MAX(id) FROM ProviderItems").pluck().get() as number | null) ?? 0;
  for (let after = 0; after < last; after += 5_000) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    const matches = await runRead("derivativeMatches", after, after + 5_000);
    if (matches.length === 0) continue;
    await withSqliteWriteGate(() => db.prepare(`
      UPDATE ProviderTrackMatches SET matcher_version = 0,
        recording_id = COALESCE((SELECT track.recording_id FROM Tracks track WHERE track.id = track_id), recording_id)
      WHERE decision_source = 'automatic' AND provider_edition_match_id IN (SELECT value FROM json_each(?))
    `).run(JSON.stringify(matches.map((match) => match.matchId))), "matcher-replay:derivative");
    yield* new Set(matches.map((match) => match.releaseId));
  }
}

/**
 * Bring every stored automatic match to the current matcher version, once per
 * version: matches written since are already current, so later starts have
 * nothing to look for.
 */
export async function runStoredMatcherReplay(inUseRetryMs = IN_USE_RETRY_MS): Promise<void> {
  const version = String(PROVIDER_TRACK_MATCHER_VERSION);
  if (!completed(COMPLETED_VERSION_KEY, version)) {
    const replayed = await replayUntilDone(staleReleaseIds(), inUseRetryMs);
    await complete(COMPLETED_VERSION_KEY, version, "Matcher version up to which every stored automatic match was replayed");
    console.log(`[matcher-replay] ${replayed} provider release(s) replayed at matcher version ${version}`);
  }
}

/**
 * Drop the automatic matches with releases by somebody else. A catalogue refresh
 * can name the performers of an album only after it was matched. A release that a
 * download is using waits for the next housekeeping.
 */
export async function dropImitatingReleases(
  options?: { isCancelled?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): Promise<void> {
  const { replayed } = await replayReleases(imitatingReleaseIds(options), options);
  if (replayed > 0) console.log(`[matcher-replay] ${replayed} release(s) by somebody else no longer stand in for the real album`);
}

/**
 * Start the local matcher replay after listen. Does not block startup.
 * Set DISCOGENIUS_MATCHER_REPLAY=0 to leave stored rows for artist refresh.
 */
export function startStoredMatcherReplay(): void {
  if (started) return;
  if (process.env.DISCOGENIUS_MATCHER_REPLAY === "0") {
    console.log("[matcher-replay] disabled via DISCOGENIUS_MATCHER_REPLAY=0");
    return;
  }
  started = true;
  void runStoredMatcherReplay().catch((error) => {
    console.warn("[matcher-replay] stopped; the next start continues:", error);
  });
}
