import { db, retrySqliteBusySync } from "../../database.js";
import { CommandTrigger } from "../commands/command-trigger.js";
import {
  CommandNames,
  type CommandName,
} from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { appEvents, AppEvent } from "../commands/app-events.js";
import {
  evaluateAcquisitionDownload,
  resolveEnabledAudioLibraryTarget,
  type AcquisitionWaitReason,
} from "../music/acquisition-download-command.js";
import { evaluateWaitingAcquisitionPlan } from "./waiting-acquisition-plan.js";
import type { AnyCommandBody } from "../commands/command-model.js";
import { authHoldRecord, providerNeedsReauth } from "../providers/provider-auth-state.js";

export type DownloadWaitMediaKind = "album" | "track" | "video";
export type DownloadWaitPosition = "front" | "back";

export interface DownloadWaitEnqueueInput {
  refKey: string;
  mediaKind: DownloadWaitMediaKind;
  commandName: typeof CommandNames.DownloadAlbum
    | typeof CommandNames.DownloadTrack
    | typeof CommandNames.DownloadVideo;
  planId?: number | null;
  trackIds?: readonly number[];
  provider?: string | null;
  providerId?: string | null;
  artistId?: string | null;
  albumId?: string | null;
  title?: string | null;
  artist?: string | null;
  cover?: string | null;
  quality?: string | null;
  slot?: string | null;
  payload?: Record<string, unknown>;
  priority?: number;
  trigger?: number;
  /** Tidarr: user-initiated items sit before the first waiting row. */
  position?: DownloadWaitPosition;
  /** Set false when the caller will notify once after a batch. */
  notify?: boolean;
}

export interface DownloadWaitEnqueueResult {
  id: number;
  created: boolean;
  commandId: number | null;
}

export interface DownloadWaitRow {
  id: number;
  ref_key: string;
  media_kind: DownloadWaitMediaKind;
  command_name: string;
  plan_id: number | null;
  track_ids: number[];
  provider: string | null;
  provider_id: string | null;
  artist_id: string | null;
  album_id: string | null;
  title: string | null;
  artist: string | null;
  cover: string | null;
  quality: string | null;
  slot: string | null;
  payload: Record<string, unknown>;
  queue_order: number;
  priority: number;
  trigger: number;
  command_id: number | null;
  claimed_at: string | null;
  created_at: string;
  updated_at: string;
}

const QUEUE_RANK_STEP = 1024;
/** Block offset applied to waiting rows from the first upgrade onward when missing inserts fill the gap. */
const QUEUE_RANK_SHIFT = QUEUE_RANK_STEP * 1024;
const QUEUE_REBALANCE_WINDOW = 64;
const CUTOVER_NOTIFY = true;

export type QueueRankRow = { id: number; queue_order: number };

const CLAIM_PAGE_SIZE = 40;

function compareRank(left: QueueRankRow, right: QueueRankRow): number {
  return left.queue_order - right.queue_order || left.id - right.id;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseTrackIds(value: unknown): number[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is number => Number.isInteger(item) && item > 0);
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is number => Number.isInteger(item) && item > 0)
      : [];
  } catch {
    return [];
  }
}

function hydrateWaitRow(row: Record<string, unknown>): DownloadWaitRow {
  return {
    id: Number(row.id),
    ref_key: String(row.ref_key),
    media_kind: row.media_kind === "video" || row.media_kind === "track" ? row.media_kind : "album",
    command_name: String(row.command_name),
    plan_id: row.plan_id == null ? null : Number(row.plan_id),
    track_ids: parseTrackIds(row.track_ids),
    provider: row.provider == null ? null : String(row.provider),
    provider_id: row.provider_id == null ? null : String(row.provider_id),
    artist_id: row.artist_id == null ? null : String(row.artist_id),
    album_id: row.album_id == null ? null : String(row.album_id),
    title: row.title == null ? null : String(row.title),
    artist: row.artist == null ? null : String(row.artist),
    cover: row.cover == null ? null : String(row.cover),
    quality: row.quality == null ? null : String(row.quality),
    slot: row.slot == null ? null : String(row.slot),
    payload: parseJsonObject(row.payload),
    queue_order: Number(row.queue_order),
    priority: Number(row.priority ?? 0),
    trigger: Number(row.trigger ?? 0),
    command_id: row.command_id == null ? null : Number(row.command_id),
    claimed_at: row.claimed_at == null ? null : String(row.claimed_at),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function allocateFractionalQueueRanks(
  previousRank: number | null,
  nextRank: number | null,
  count: number,
): number[] | null {
  if (count <= 0) return [];

  if (previousRank == null && nextRank == null) {
    return Array.from({ length: count }, (_, index) => QUEUE_RANK_STEP * (index + 1));
  }

  if (previousRank == null && nextRank != null) {
    const first = nextRank - (QUEUE_RANK_STEP * count);
    const ranks = Array.from({ length: count }, (_, index) => first + (QUEUE_RANK_STEP * index));
    return ranks.every((rank) => Number.isFinite(rank) && rank < nextRank) ? ranks : null;
  }

  if (previousRank != null && nextRank == null) {
    const ranks = Array.from({ length: count }, (_, index) => previousRank + (QUEUE_RANK_STEP * (index + 1)));
    return ranks.every((rank) => Number.isFinite(rank) && rank > previousRank) ? ranks : null;
  }

  const previous = previousRank as number;
  const next = nextRank as number;
  const step = (next - previous) / (count + 1);
  if (!Number.isFinite(step) || step <= 0) return null;

  const ranks = Array.from({ length: count }, (_, index) => previous + (step * (index + 1)));
  let last = previous;
  for (const rank of ranks) {
    if (!Number.isFinite(rank) || rank <= last || rank >= next) return null;
    last = rank;
  }
  return ranks;
}

function notifyQueueChanged(): void {
  if (!CUTOVER_NOTIFY) return;
  appEvents.emit(AppEvent.QUEUE_CLEARED);
}

const SPATIAL_QUALITY_PATTERN = /\b(atmos|dolby_atmos|spatial|360ra|sony_360ra)\b/i;

export function isSpatialQualityOrOffer(quality: unknown): boolean {
  if (!quality || typeof quality !== "string") return false;
  return SPATIAL_QUALITY_PATTERN.test(quality.trim());
}

function isSpatialAudioVariant(variantId: unknown): boolean {
  const id = Number(variantId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const variant = db.prepare(`
    SELECT quality_class, spatial_format FROM ProviderItemAudioVariants WHERE id = ?
  `).get(id) as { quality_class?: string | null; spatial_format?: string | null } | undefined;
  return Boolean(variant && (variant.quality_class === "spatial" || variant.spatial_format));
}

function resolveWantSlot(input: DownloadWaitEnqueueInput): "stereo" | "spatial" | null {
  const payload = input.payload ?? {};
  const explicit = String(input.slot || payload.slot || "").trim().toLowerCase();
  if (explicit === "stereo" || explicit === "spatial") return explicit;

  let libraryId = Number(payload.libraryId);
  if (!(Number.isInteger(libraryId) && libraryId > 0) && input.planId != null) {
    const planRow = db.prepare(`
      SELECT library_id
      FROM AcquisitionPlans
      WHERE id = ?
    `).get(input.planId) as { library_id?: number } | undefined;
    libraryId = Number(planRow?.library_id);
  }
  if (Number.isInteger(libraryId) && libraryId > 0) {
    return resolveEnabledAudioLibraryTarget(db, libraryId)?.slot ?? null;
  }
  return null;
}

/**
 * A stereo want is never filled by a spatial offer (AGENTS.md: Atmos vs
 * stereo). Enforced at enqueue so no caller can slip a spatial source into a
 * stereo slot. An unknown want slot is not assumed to be stereo.
 */
export function assertStereoWantNotFilledBySpatialOffer(input: DownloadWaitEnqueueInput): void {
  if (input.mediaKind === "video") return;
  if (resolveWantSlot(input) !== "stereo") return;

  const payload = input.payload ?? {};
  const fail = () => {
    throw new Error("Stereo want cannot be filled by a spatial offer");
  };
  if (isSpatialQualityOrOffer(input.quality) || isSpatialQualityOrOffer(payload.quality)) fail();
  if (isSpatialAudioVariant(payload.provider_audio_variant_id ?? payload.providerAudioVariantId)) fail();
  if (Array.isArray(payload.trackOffers)) {
    for (const offer of payload.trackOffers as Array<Record<string, unknown> | null>) {
      if (isSpatialQualityOrOffer(offer?.quality) || isSpatialAudioVariant(offer?.providerAudioVariantId)) fail();
    }
  }
}

export class DownloadWaitQueue {
  static get(id: number): DownloadWaitRow | null {
    const row = db.prepare(`SELECT * FROM DownloadQueue WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? hydrateWaitRow(row) : null;
  }

  static getByRefKey(refKey: string): DownloadWaitRow | null {
    const row = db.prepare(`
      SELECT * FROM DownloadQueue
      WHERE ref_key = ?
      ORDER BY id
      LIMIT 1
    `).get(refKey) as Record<string, unknown> | undefined;
    return row ? hydrateWaitRow(row) : null;
  }

  private static findExistingTypedJob(input: DownloadWaitEnqueueInput, refKey: string): DownloadWaitRow | null {
    const row = db.prepare(`
      SELECT * FROM DownloadQueue
      WHERE media_kind = ?
        AND ref_key = ?
        AND COALESCE(provider, '') = COALESCE(?, '')
        AND COALESCE(slot, '') = COALESCE(?, '')
      LIMIT 1
    `).get(
      input.mediaKind,
      refKey,
      input.provider ?? null,
      input.slot ?? null,
    ) as Record<string, unknown> | undefined;
    return row ? hydrateWaitRow(row) : null;
  }

  /**
   * Manual video downloads key the wait row by provider id; Download Missing
   * keys it by recording id. Treat the same provider video as already queued
   * either way so a Download Missing pass cannot start a second copy while
   * the first job is still downloading.
   */
  private static findExistingVideoJob(input: DownloadWaitEnqueueInput): DownloadWaitRow | null {
    if (input.mediaKind !== "video") return null;
    const providerId = String(input.providerId || "").trim();
    if (!providerId) return null;
    const row = db.prepare(`
      SELECT * FROM DownloadQueue
      WHERE media_kind = 'video'
        AND COALESCE(provider, '') = COALESCE(?, '')
        AND CAST(provider_id AS TEXT) = CAST(? AS TEXT)
      LIMIT 1
    `).get(input.provider ?? null, providerId) as Record<string, unknown> | undefined;
    return row ? hydrateWaitRow(row) : null;
  }

  /**
   * Album waits are keyed by acquisition plan id. Curation replaces an
   * edition's plan (new offer, re-plan after refresh), which used to leave
   * the old wait row behind and append a second one for the same edition.
   * One album download per library and edition (release MBID) is
   * the invariant: a newer plan takes over the waiting row in place (keeping
   * its queue position), and a running download is never duplicated.
   * Track-subset plans keep their own rows.
   */
  private static albumIdentity(input: DownloadWaitEnqueueInput): { library_id: number; edition_id: number } | null {
    if (input.mediaKind !== "album") return null;
    if ((input.trackIds?.length ?? 0) > 0) return null;
    if (input.planId == null) return null;
    const plan = db.prepare(`SELECT library_id, edition_id FROM AcquisitionPlans WHERE id = ?`)
      .get(input.planId) as { library_id: number | null; edition_id: number | null } | undefined;
    if (!plan || plan.library_id == null || plan.edition_id == null) return null;
    return { library_id: plan.library_id, edition_id: plan.edition_id };
  }

  private static adoptExistingAlbumJob(input: DownloadWaitEnqueueInput, refKey: string): DownloadWaitRow | null {
    const plan = this.albumIdentity(input);
    if (!plan) return null;
    // The identity lives on the row (idx_download_queue_album_edition), so a
    // row whose plan was replaced and deleted is still found. Legacy rows
    // without identity fall back to the plan join.
    const row = (db.prepare(`
      SELECT * FROM DownloadQueue
      WHERE library_id = ? AND edition_id = ? AND media_kind = 'album' AND track_ids IS NULL
      LIMIT 1
    `).get(plan.library_id, plan.edition_id) ?? db.prepare(`
      SELECT queue.* FROM AcquisitionPlans plan
      JOIN DownloadQueue queue ON queue.plan_id = plan.id
      WHERE plan.library_id = ? AND plan.edition_id = ?
        AND queue.media_kind = 'album' AND queue.track_ids IS NULL AND queue.edition_id IS NULL
      ORDER BY (queue.command_id IS NOT NULL) DESC, queue.queue_order, queue.id
      LIMIT 1
    `).get(plan.library_id, plan.edition_id)) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = hydrateWaitRow(row);
    if (existing.command_id == null && existing.ref_key !== refKey) {
      const conflict = db.prepare(`
        SELECT id FROM DownloadQueue WHERE media_kind = 'album' AND ref_key = ? AND id != ? LIMIT 1
      `).get(refKey, existing.id);
      if (!conflict) {
        db.prepare(`
          UPDATE DownloadQueue
          SET ref_key = ?, plan_id = ?, library_id = ?, edition_id = ?, provider = ?, provider_id = ?, quality = ?,
              title = COALESCE(?, title), artist = COALESCE(?, artist), cover = COALESCE(?, cover),
              payload = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND command_id IS NULL
        `).run(
          refKey,
          input.planId ?? null,
          plan.library_id,
          plan.edition_id,
          input.provider ?? null,
          input.providerId ?? null,
          input.quality ?? null,
          input.title ?? null,
          input.artist ?? null,
          input.cover ?? null,
          JSON.stringify(input.payload ?? {}),
          existing.id,
        );
        return this.get(existing.id) ?? existing;
      }
    }
    return existing;
  }

  /**
   * Remove waiting (unclaimed) rows in one statement. Running and claimed
   * downloads are never touched. Used by the queue prune endpoint.
   */
  static pruneUnclaimed(options: { mediaKind?: DownloadWaitMediaKind | null; dryRun?: boolean } = {}): number {
    const kind = options.mediaKind ?? null;
    if (options.dryRun) {
      const row = db.prepare(`
        SELECT COUNT(*) AS count FROM DownloadQueue
        WHERE command_id IS NULL AND (? IS NULL OR media_kind = ?)
      `).get(kind, kind) as { count?: number };
      return Number(row.count || 0);
    }
    const result = db.prepare(`
      DELETE FROM DownloadQueue
      WHERE command_id IS NULL AND (? IS NULL OR media_kind = ?)
    `).run(kind, kind);
    const removed = Number(result.changes ?? 0);
    if (removed > 0) notifyQueueChanged();
    return removed;
  }

  /**
   * Drop waiting album rows that duplicate another album row for the same
   * library and edition (whole-album rows only). Keeps the claimed row, or
   * else the one nearest the front of the queue.
   */
  static dedupeUnclaimedAlbums(options: { dryRun?: boolean } = {}): number {
    const dupes = `
      SELECT id FROM (
        SELECT queue.id AS id, queue.command_id AS command_id, ROW_NUMBER() OVER (
          PARTITION BY COALESCE(queue.library_id, plan.library_id), COALESCE(queue.edition_id, plan.edition_id)
          ORDER BY (queue.command_id IS NOT NULL) DESC, (queue.edition_id IS NOT NULL) DESC, queue.queue_order, queue.id
        ) AS rn
        FROM DownloadQueue queue
        LEFT JOIN AcquisitionPlans plan ON plan.id = queue.plan_id
        WHERE queue.media_kind = 'album' AND queue.track_ids IS NULL
          AND COALESCE(queue.edition_id, plan.edition_id) IS NOT NULL
      ) WHERE rn > 1 AND command_id IS NULL
    `;
    if (options.dryRun) {
      const row = db.prepare(`SELECT COUNT(*) AS count FROM (${dupes})`).get() as { count?: number };
      return Number(row.count || 0);
    }
    const result = db.prepare(`DELETE FROM DownloadQueue WHERE id IN (${dupes})`).run();
    const removed = Number(result.changes ?? 0);
    if (removed > 0) notifyQueueChanged();
    return removed;
  }

  static getByCommandId(commandId: number): DownloadWaitRow | null {
    const row = db.prepare(`
      SELECT * FROM DownloadQueue WHERE command_id = ?
    `).get(commandId) as Record<string, unknown> | undefined;
    return row ? hydrateWaitRow(row) : null;
  }

  static getIdByCommandId(commandId: number): number | null {
    const row = db.prepare(`
      SELECT id FROM DownloadQueue WHERE command_id = ?
    `).get(commandId) as { id?: number } | undefined;
    return row?.id != null ? Number(row.id) : null;
  }

  static count(): number {
    const row = db.prepare(`SELECT COUNT(*) AS count FROM DownloadQueue`).get() as { count?: number };
    return Number(row.count || 0);
  }

  static countUnclaimed(): number {
    const row = db.prepare(`
      SELECT COUNT(*) AS count FROM DownloadQueue WHERE command_id IS NULL
    `).get() as { count?: number };
    return Number(row.count || 0);
  }

  static countUnclaimedByCommandName(): Map<string, number> {
    const rows = db.prepare(`
      SELECT command_name AS name, COUNT(*) AS count
      FROM DownloadQueue INDEXED BY idx_download_queue_unclaimed_names
      WHERE command_id IS NULL
      GROUP BY command_name
    `).all() as Array<{ name: string; count: number }>;
    return new Map(rows.map((row) => [row.name, Number(row.count)]));
  }

  /** Cheap read-only check so callers skip the write gate when no unclaimed commands exist. */
  static hasUnclaimedDownloadCommands(): boolean {
    return db.prepare(`
      SELECT 1
      FROM commands
      WHERE name IN ('DownloadTrack', 'DownloadVideo', 'DownloadAlbum')
        AND status = 'queued'
        AND (NOT json_valid(payload) OR json_type(payload, '$.downloadImportHandoff') IS NULL)
        AND id NOT IN (
          SELECT command_id FROM DownloadQueue WHERE command_id IS NOT NULL
        )
      LIMIT 1
    `).get() != null;
  }

  /**
   * Waiting work lives in DownloadQueue. A queued Download* command with no
   * wait-row claim is leftover cutover/pause debris and must not age /health
   * or jump the wait list.
   */
  static dropUnclaimedDownloadCommands(): number {
    const result = db.prepare(`
      DELETE FROM commands
      WHERE name IN ('DownloadTrack', 'DownloadVideo', 'DownloadAlbum')
        AND status = 'queued'
        AND (NOT json_valid(payload) OR json_type(payload, '$.downloadImportHandoff') IS NULL)
        AND id NOT IN (
          SELECT command_id FROM DownloadQueue WHERE command_id IS NOT NULL
        )
    `).run();
    return Number(result.changes ?? 0);
  }

  static enqueue(input: DownloadWaitEnqueueInput): DownloadWaitEnqueueResult {
    const refKey = String(input.refKey || "").trim();
    if (!refKey) {
      throw new Error("Download wait queue requires a refKey.");
    }

    assertStereoWantNotFilledBySpatialOffer(input);

    const existing = this.findExistingTypedJob(input, refKey)
      ?? this.findExistingVideoJob(input)
      ?? this.adoptExistingAlbumJob(input, refKey);
    if (existing) {
      return { id: existing.id, created: false, commandId: existing.command_id };
    }

    const position = input.position === "front" ? "front" : "back";
    const payload = { ...(input.payload ?? {}) };
    const providerId = String(input.provider || payload.provider || "").trim().toLowerCase();
    if (providerId && providerNeedsReauth(providerId) && payload.authHold == null) {
      payload.authHold = authHoldRecord(providerId);
    }
    const trackIds = input.trackIds ?? [];
    const identity = this.albumIdentity(input);
    const inserted = retrySqliteBusySync(() => db.transaction(() => {
      const rank = position === "front" ? this.nextFrontRank()
        : payload.reason === "upgrade" ? this.nextAppendRank() : this.nextMissingRank();
      const info = db.prepare(`
        INSERT INTO DownloadQueue (
          ref_key, media_kind, command_name, plan_id, library_id, edition_id, track_ids,
          provider, provider_id, artist_id, album_id,
          title, artist, cover, quality, slot, payload,
          queue_order, priority, trigger
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        refKey,
        input.mediaKind,
        input.commandName,
        input.planId ?? null,
        identity?.library_id ?? null,
        identity?.edition_id ?? null,
        trackIds.length > 0 ? JSON.stringify(trackIds) : null,
        input.provider ?? null,
        input.providerId ?? null,
        input.artistId ?? null,
        input.albumId ?? null,
        input.title ?? null,
        input.artist ?? null,
        input.cover ?? null,
        input.quality ?? null,
        input.slot ?? null,
        JSON.stringify(payload),
        rank,
        input.priority ?? 0,
        input.trigger ?? CommandTrigger.Unspecified,
      );
      return Number(info.lastInsertRowid);
    })());

    if (input.notify !== false) {
      notifyQueueChanged();
    }
    return { id: inserted, created: true, commandId: null };
  }

  static notifyChanged(): void {
    notifyQueueChanged();
  }

  static enqueueMany(inputs: readonly DownloadWaitEnqueueInput[]): {
    ids: number[];
    created: number;
  } {
    if (inputs.length === 0) {
      return { ids: [], created: 0 };
    }

    const ids: number[] = [];
    let created = 0;
    const tx = db.transaction(() => {
      for (const input of inputs) {
        const result = this.enqueue(input);
        ids.push(result.id);
        if (result.created) created += 1;
      }
    });
    tx();
    if (created > 0) {
      notifyQueueChanged();
    }
    return { ids, created };
  }

  static remove(id: number): DownloadWaitRow | null {
    const row = this.get(id);
    if (!row) return null;
    db.prepare(`DELETE FROM DownloadQueue WHERE id = ?`).run(id);
    notifyQueueChanged();
    return row;
  }

  static removeByCommandId(commandId: number): boolean {
    return this.finishClaimed(commandId) != null;
  }

  /**
   * Drop the wait row for a finished command and return its public queue id.
   * Capture that id *before* emitting SSE: once the row is gone,
   * `getIdByCommandId` can no longer map the command onto the wait-row jobId
   * the Queue page keys on.
   */
  static finishClaimed(commandId: number): number | null {
    const waitId = this.getIdByCommandId(commandId);
    if (waitId == null) return null;
    db.prepare(`DELETE FROM DownloadQueue WHERE id = ?`).run(waitId);
    notifyQueueChanged();
    return waitId;
  }

  /**
   * Read-only admission planning for one bounded page. Evaluates candidate
   * acquisition plans outside the SQLite write gate so the caller can persist
   * reason updates and the single winning claim in short, bounded write chunks.
   */
  static planNextPage(
    excludeProviders: ReadonlySet<string> = new Set(),
    after: QueueRankRow | null = null,
  ): {
    winner: {
      wait: DownloadWaitRow;
      commandName: CommandName;
      body: AnyCommandBody;
      refId: string;
    } | null;
    reasonUpdates: Array<{ wait: DownloadWaitRow; reason: AcquisitionWaitReason | null }>;
    satisfiedWaits: Array<{
      wait: DownloadWaitRow;
      command: { name: CommandName; body: AnyCommandBody; refId: string };
    }>;
    nextCursor: QueueRankRow | null;
    verificationWait?: DownloadWaitRow;
  } {
    const { candidates, bound } = this.readCandidatePage(excludeProviders, after);
    const reasonUpdates: Array<{ wait: DownloadWaitRow; reason: AcquisitionWaitReason | null }> = [];
    const satisfiedWaits: Array<{
      wait: DownloadWaitRow;
      command: { name: CommandName; body: AnyCommandBody; refId: string };
    }> = [];

    for (const { raw } of candidates) {
      const wait = hydrateWaitRow(raw);
      const provider = (wait.provider || String(wait.payload.provider || "")).toLowerCase();
      if (provider && (excludeProviders.has(provider) || providerNeedsReauth(provider))) {
        continue;
      }

      if (wait.plan_id != null) {
        const plan = evaluateWaitingAcquisitionPlan(db, wait.plan_id, wait.payload, wait.provider);
        const result = plan.status === "blocked"
          ? plan
          : evaluateAcquisitionDownload(db, plan.planId, { trackIds: wait.track_ids });

        if (result.status === "blocked") {
          if ((wait.payload.acquisitionWaitReason ?? null) !== result.reason) {
            reasonUpdates.push({ wait, reason: result.reason });
          }
          if (result.reason === "imported_files_need_verification") {
            return {
              winner: null,
              reasonUpdates,
              satisfiedWaits,
              nextCursor: { id: wait.id, queue_order: wait.queue_order },
              verificationWait: wait,
            };
          }
          continue;
        }

        if ((wait.payload.acquisitionWaitReason ?? null) !== null) {
          reasonUpdates.push({ wait, reason: null });
        }

        if (result.status === "satisfied") {
          satisfiedWaits.push({ wait, command: result.command });
          continue;
        }

        return {
          winner: {
            wait,
            commandName: result.command.name,
            body: result.command.body,
            refId: result.command.refId,
          },
          reasonUpdates,
          satisfiedWaits,
          nextCursor: null,
        };
      }

      const body = {
        ...wait.payload,
        type: wait.media_kind,
        provider: wait.provider ?? wait.payload.provider,
        providerId: wait.provider_id ?? wait.payload.providerId,
        title: wait.title ?? wait.payload.title,
        artist: wait.artist ?? wait.payload.artist,
        cover: wait.cover ?? wait.payload.cover,
        quality: wait.quality ?? wait.payload.quality,
        slot: wait.slot ?? wait.payload.slot,
        albumId: wait.album_id ?? wait.payload.albumId,
        album_id: wait.album_id ?? wait.payload.album_id,
      } as AnyCommandBody;

      return {
        winner: {
          wait,
          commandName: wait.command_name as CommandName,
          body,
          refId: wait.ref_key,
        },
        reasonUpdates,
        satisfiedWaits,
        nextCursor: null,
      };
    }

    return { winner: null, reasonUpdates, satisfiedWaits, nextCursor: bound };
  }

  static notifyQueueChanged(): void {
    notifyQueueChanged();
  }

  static applyAdmissionReasonUpdate(wait: DownloadWaitRow, reason: AcquisitionWaitReason | null): void {
    this.setAdmissionReason(wait, reason);
  }

  static commitSatisfiedWait(item: {
    wait: DownloadWaitRow;
    command: { name: CommandName; body: AnyCommandBody; refId: string };
  }): boolean {
    const current = this.get(item.wait.id);
    if (!current || current.command_id != null || current.plan_id == null) return false;
    const provider = (current.provider || String(current.payload.provider || "")).toLowerCase();
    if (provider && providerNeedsReauth(provider)) return false;

    const plan = evaluateWaitingAcquisitionPlan(db, current.plan_id, current.payload, current.provider);
    const result = plan.status === "blocked"
      ? plan
      : evaluateAcquisitionDownload(db, plan.planId, { trackIds: current.track_ids });
    if (result.status !== "satisfied") return false;

    db.transaction(() => {
      const commandId = CommandQueueManager.push(result.command.name, {
        ...result.command.body,
        downloadState: {
          ...result.command.body.downloadState,
          state: "completed",
          progress: 100,
          statusMessage: "Already imported; files verified",
        },
      }, `verified-wait:${current.id}`, current.priority, current.trigger);
      if (!commandId || !CommandQueueManager.complete(commandId)) {
        throw new Error("Could not record verified acquisition completion");
      }
      db.prepare("DELETE FROM DownloadQueue WHERE id = ? AND command_id IS NULL").run(current.id);
    })();
    return true;
  }

  static commitPlannedClaim(winner: {
    wait: DownloadWaitRow;
    commandName: CommandName;
    body: AnyCommandBody;
    refId: string;
  }): { wait: DownloadWaitRow; commandId: number } | null {
    const current = this.get(winner.wait.id);
    if (!current || current.command_id != null) {
      return current?.command_id != null ? { wait: current, commandId: current.command_id } : null;
    }
    const provider = (current.provider || String(current.payload.provider || "")).toLowerCase();
    if (provider && providerNeedsReauth(provider)) return null;

    let commandName = winner.commandName;
    let body = winner.body;
    let refId = winner.refId;

    if (current.plan_id != null) {
      if (
        winner.wait.plan_id !== current.plan_id
        || (current.provider ?? null) !== (winner.wait.provider ?? null)
        || JSON.stringify(current.track_ids) !== JSON.stringify(winner.wait.track_ids)
      ) {
        return null;
      }
      const plan = evaluateWaitingAcquisitionPlan(db, current.plan_id, current.payload, current.provider);
      const result = plan.status === "blocked"
        ? plan
        : evaluateAcquisitionDownload(db, plan.planId, { trackIds: current.track_ids });
      if (result.status !== "ready") return null;
      commandName = result.command.name;
      body = result.command.body;
      refId = result.command.refId;
    } else {
      if (
        winner.wait.plan_id != null
        || current.updated_at !== winner.wait.updated_at
        || current.command_name !== winner.wait.command_name
        || current.ref_key !== winner.wait.ref_key
        || current.media_kind !== winner.wait.media_kind
        || current.provider !== winner.wait.provider
        || current.provider_id !== winner.wait.provider_id
        || current.quality !== winner.wait.quality
        || current.slot !== winner.wait.slot
        || current.album_id !== winner.wait.album_id
        || JSON.stringify(current.payload) !== JSON.stringify(winner.wait.payload)
      ) {
        return null;
      }
    }

    // Push the command and link it to the wait row atomically: a crash or a
    // lost race between the two statements must not leave an unlinked command.
    const commandId = db.transaction((): number => {
      const pushed = CommandQueueManager.push(
        commandName,
        body,
        refId,
        current.priority,
        current.trigger,
      );
      if (pushed <= 0) {
        this.remove(current.id);
        return 0;
      }
      const linked = db.prepare(`
        UPDATE DownloadQueue
        SET command_id = ?, claimed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND command_id IS NULL
      `).run(pushed, current.id);
      if (linked.changes !== 1) {
        throw new Error("Wait row " + current.id + " was claimed concurrently");
      }
      return pushed;
    })();
    if (commandId <= 0) return null;

    const claimed = this.get(current.id);
    return { wait: claimed ?? { ...current, command_id: commandId }, commandId };
  }

  private static readCandidatePage(
    excludeProviders: ReadonlySet<string>,
    after: QueueRankRow | null,
  ): {
    candidates: Array<{ raw: Record<string, unknown>; rank: QueueRankRow }>;
    bound: QueueRankRow | null;
  } {
    const groups = (db.prepare(`
      WITH RECURSIVE grouped(name) AS (
        SELECT (SELECT LOWER(provider) FROM DownloadQueue INDEXED BY idx_download_queue_provider_order
                WHERE LOWER(provider) >= '' ORDER BY LOWER(provider) LIMIT 1)
        UNION ALL
        SELECT (SELECT LOWER(provider) FROM DownloadQueue INDEXED BY idx_download_queue_provider_order
                WHERE LOWER(provider) > grouped.name ORDER BY LOWER(provider) LIMIT 1)
        FROM grouped WHERE grouped.name IS NOT NULL
      )
      SELECT name FROM grouped WHERE name IS NOT NULL
    `).all() as Array<{ name: string }>).map((row) => row.name);
    const page = db.prepare(`
      SELECT *
      FROM DownloadQueue INDEXED BY idx_download_queue_provider_order
      WHERE LOWER(provider) IS ?
        AND command_id IS NULL
        ${after ? "AND (queue_order, id) > (?, ?)" : ""}
      ORDER BY queue_order ASC, id ASC
      LIMIT ${CLAIM_PAGE_SIZE}
    `);
    let bound: QueueRankRow | null = null;
    const pages: Array<Record<string, unknown>[]> = [];
    for (const group of [null, ...groups]) {
      if (group != null && (excludeProviders.has(group) || providerNeedsReauth(group))) continue;
      const rows = page.all(group, ...(after ? [after.queue_order, after.id] : [])) as Array<Record<string, unknown>>;
      pages.push(rows);
      const last = rows.at(-1);
      if (rows.length === CLAIM_PAGE_SIZE && last) {
        const rank = { id: Number(last.id), queue_order: Number(last.queue_order) };
        if (!bound || compareRank(rank, bound) < 0) bound = rank;
      }
    }
    // Rows past the shortest full page are not yet comparable with the rows
    // that page left unread; they come back on the next turn.
    const candidates = pages.flat()
      .map((raw) => ({ raw, rank: { id: Number(raw.id), queue_order: Number(raw.queue_order) } }))
      .filter(({ rank }) => !bound || compareRank(rank, bound) <= 0)
      .sort((left, right) => compareRank(left.rank, right.rank));
    return { candidates, bound };
  }

  /** Put a started download back on its wait row without failing it or burning a retry. */
  static releaseForAuthHold(commandId: number, provider: string): void {
    const hold = JSON.stringify(authHoldRecord(provider));
    const release = db.transaction(() => {
      db.prepare(`
        UPDATE DownloadQueue
        SET command_id = NULL,
            claimed_at = NULL,
            payload = json_set(
              CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,
              '$.authHold',
              json(?)
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE command_id = ?
      `).run(hold, commandId);
      db.prepare(`DELETE FROM commands WHERE id = ? AND status = 'started'`).run(commandId);
    });
    release();
    notifyQueueChanged();
  }

  static claim(waitId: number, verifiedTrackIds?: ReadonlySet<number>): { wait: DownloadWaitRow; commandId: number } | null {
    const wait = this.get(waitId);
    if (!wait || wait.command_id != null) {
      return wait?.command_id != null
        ? { wait, commandId: wait.command_id }
        : null;
    }

    const provider = (wait.provider || String(wait.payload.provider || "")).toLowerCase();
    if (provider && providerNeedsReauth(provider)) return null;

    let commandName: CommandName = wait.command_name as CommandName;
    let body: AnyCommandBody;
    let refId = wait.ref_key;

    if (wait.plan_id != null) {
      const plan = evaluateWaitingAcquisitionPlan(db, wait.plan_id, wait.payload, wait.provider);
      const result = plan.status === "blocked" ? plan : evaluateAcquisitionDownload(db, plan.planId, { trackIds: wait.track_ids, verifiedTrackIds });
      // Unavailable, stale or ambiguous plans are not cancelled requests.
      // Keep their exact intent until replanning or an explicit user cancellation.
      if (result.status === "blocked") {
        this.setAdmissionReason(wait, result.reason);
        return null;
      }
      this.setAdmissionReason(wait, null);
      const command = result.command;
      if (result.status === 'satisfied') {
        db.transaction(() => {
          const commandId = CommandQueueManager.push(command.name, {
            ...command.body, downloadState: { ...command.body.downloadState, state:'completed',
              progress:100,statusMessage:'Already imported; files verified' },
          }, `verified-wait:${wait.id}`, wait.priority, wait.trigger);
          if (!commandId || !CommandQueueManager.complete(commandId)) throw new Error('Could not record verified acquisition completion');
          db.prepare('DELETE FROM DownloadQueue WHERE id=? AND command_id IS NULL').run(wait.id);
        })();
        notifyQueueChanged();
        return null;
      }
      commandName = command.name;
      body = command.body;
      refId = command.refId;
    } else {
      body = {
        ...wait.payload,
        type: wait.media_kind,
        provider: wait.provider ?? wait.payload.provider,
        providerId: wait.provider_id ?? wait.payload.providerId,
        title: wait.title ?? wait.payload.title,
        artist: wait.artist ?? wait.payload.artist,
        cover: wait.cover ?? wait.payload.cover,
        quality: wait.quality ?? wait.payload.quality,
        slot: wait.slot ?? wait.payload.slot,
        albumId: wait.album_id ?? wait.payload.albumId,
        album_id: wait.album_id ?? wait.payload.album_id,
      } as AnyCommandBody;
    }

    const commandId = CommandQueueManager.push(
      commandName,
      body,
      refId,
      wait.priority,
      wait.trigger,
    );
    if (commandId <= 0) {
      this.remove(wait.id);
      return null;
    }

    db.prepare(`
      UPDATE DownloadQueue
      SET command_id = ?, claimed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND command_id IS NULL
    `).run(commandId, wait.id);

    const claimed = this.get(wait.id);
    if (!claimed?.command_id) {
      return { wait: { ...wait, command_id: commandId }, commandId };
    }
    return { wait: claimed, commandId: claimed.command_id };
  }

  private static setAdmissionReason(wait: DownloadWaitRow, reason: AcquisitionWaitReason | null): void {
    if ((wait.payload.acquisitionWaitReason ?? null) === reason) return;
    if (reason) {
      db.prepare(`
        UPDATE DownloadQueue
        SET payload = json_set(
              CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,
              '$.acquisitionWaitReason',
              ?
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND command_id IS NULL
      `).run(reason, wait.id);
    } else {
      db.prepare(`
        UPDATE DownloadQueue
        SET payload = json_remove(
              CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,
              '$.acquisitionWaitReason'
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND command_id IS NULL
      `).run(wait.id);
    }
    // Do not emit a queue kick here. A blocked pass must finish, not restart
    // itself indefinitely while reporting the same dependency.
  }

  static reorder(
    waitIds: number[],
    options: {
      beforeJobId?: number;
      afterJobId?: number;
      position?: "top" | "bottom";
    },
  ): number {
    const normalizedJobIds = waitIds.filter((id) => Number.isInteger(id) && id > 0);
    if (normalizedJobIds.length === 0) {
      throw new Error("Queue reorder requires one or more valid pending queue item ids.");
    }

    const distinctJobIds = Array.from(new Set(normalizedJobIds));
    if (distinctJobIds.length !== normalizedJobIds.length) {
      throw new Error("Queue reorder set contains duplicate queue item ids.");
    }

    const { beforeJobId, afterJobId, position } = options;
    const targetCount = Number(beforeJobId != null) + Number(afterJobId != null) + Number(position != null);
    if (targetCount !== 1 || (position != null && position !== "top" && position !== "bottom")) {
      throw new Error("Queue reorder requires exactly one target: beforeJobId, afterJobId, or position.");
    }

    const movingSet = new Set(distinctJobIds);
    const anchorJobId = beforeJobId ?? afterJobId;
    if (anchorJobId == null || movingSet.has(anchorJobId)) {
      if (position == null) {
        throw new Error("Queue reorder anchor must be a different pending queue item.");
      }
    }

    const movingClause = distinctJobIds.map(() => "?").join(",");
    const baseRemainingWhere = `
      command_id IS NULL
      AND queue_order IS NOT NULL
      AND id NOT IN (${movingClause})
    `;

    const selectPrevious = db.prepare(`
      SELECT id, queue_order
      FROM DownloadQueue
      WHERE ${baseRemainingWhere}
        AND queue_order < ?
      ORDER BY queue_order DESC, id DESC
      LIMIT 1
    `);
    const selectNext = db.prepare(`
      SELECT id, queue_order
      FROM DownloadQueue
      WHERE ${baseRemainingWhere}
        AND queue_order > ?
      ORDER BY queue_order ASC, id ASC
      LIMIT 1
    `);
    const selectFirst = db.prepare(`
      SELECT id, queue_order
      FROM DownloadQueue
      WHERE ${baseRemainingWhere}
      ORDER BY queue_order ASC, id ASC
      LIMIT 1
    `);
    const selectLast = db.prepare(`
      SELECT id, queue_order
      FROM DownloadQueue
      WHERE ${baseRemainingWhere}
      ORDER BY queue_order DESC, id DESC
      LIMIT 1
    `);

    const changed = db.transaction(() => {
      db.prepare(`
        UPDATE DownloadQueue
        SET queue_order = queue_order
        WHERE id IN (${movingClause}) AND command_id IS NULL
      `).run(...distinctJobIds);

      const movingRows = db.prepare(`
        SELECT id, queue_order
        FROM DownloadQueue
        WHERE id IN (${movingClause}) AND command_id IS NULL
      `).all(...distinctJobIds) as QueueRankRow[];
      const movingById = new Map(movingRows.map((row) => [row.id, row]));
      const movingInRequestedOrder = distinctJobIds
        .map((id) => movingById.get(id))
        .filter((row): row is QueueRankRow => row != null);
      if (movingInRequestedOrder.length !== distinctJobIds.length) {
        throw new Error("Only waiting download queue items can be reordered.");
      }

      let previousRow: QueueRankRow | undefined;
      let nextRow: QueueRankRow | undefined;
      if (position === "top") {
        nextRow = selectFirst.get(...distinctJobIds) as QueueRankRow | undefined;
      } else if (position === "bottom") {
        previousRow = selectLast.get(...distinctJobIds) as QueueRankRow | undefined;
      } else {
        const anchor = db.prepare(`
          SELECT id, queue_order
          FROM DownloadQueue
          WHERE id = ? AND command_id IS NULL AND queue_order IS NOT NULL
        `).get(anchorJobId) as QueueRankRow | undefined;
        if (!anchor) {
          // Active downloads sit above the wait list. Anchoring on one of
          // them means "before the first waiting item" (Tidarr insert-front).
          const claimedAnchor = db.prepare(`
            SELECT id FROM DownloadQueue WHERE id = ? AND command_id IS NOT NULL
          `).get(anchorJobId) as { id?: number } | undefined;
          if (!claimedAnchor || beforeJobId == null) {
            throw new Error("Queue reorder anchor is not in the pending download queue.");
          }
          nextRow = selectFirst.get(...distinctJobIds) as QueueRankRow | undefined;
        } else if (beforeJobId != null) {
          nextRow = anchor;
          previousRow = selectPrevious.get(...distinctJobIds, anchor.queue_order) as QueueRankRow | undefined;
        } else {
          previousRow = anchor;
          nextRow = selectNext.get(...distinctJobIds, anchor.queue_order) as QueueRankRow | undefined;
        }
      }

      let ranks = allocateFractionalQueueRanks(
        previousRow?.queue_order ?? null,
        nextRow?.queue_order ?? null,
        movingInRequestedOrder.length,
      );
      let rowsToRank: QueueRankRow[] = movingInRequestedOrder;

      if (!ranks) {
        const previousWindow = previousRow
          ? db.prepare(`
              SELECT id, queue_order
              FROM DownloadQueue
              WHERE ${baseRemainingWhere} AND queue_order <= ?
              ORDER BY queue_order DESC, id DESC
              LIMIT ?
            `).all(...distinctJobIds, previousRow.queue_order, QUEUE_REBALANCE_WINDOW) as QueueRankRow[]
          : [];
        const nextWindow = nextRow
          ? db.prepare(`
              SELECT id, queue_order
              FROM DownloadQueue
              WHERE ${baseRemainingWhere} AND queue_order >= ?
              ORDER BY queue_order ASC, id ASC
              LIMIT ?
            `).all(...distinctJobIds, nextRow.queue_order, QUEUE_REBALANCE_WINDOW) as QueueRankRow[]
          : [];
        previousWindow.reverse();
        const localRows = [...previousWindow, ...nextWindow]
          .filter((row, index, rows) => rows.findIndex((candidate) => candidate.id === row.id) === index);
        const insertionIndex = previousRow
          ? localRows.findIndex((row) => row.id === previousRow?.id) + 1
          : 0;
        rowsToRank = [
          ...localRows.slice(0, insertionIndex),
          ...movingInRequestedOrder,
          ...localRows.slice(insertionIndex),
        ];
        const firstLocalRank = localRows[0]?.queue_order ?? null;
        const lastLocalRank = localRows.at(-1)?.queue_order ?? null;
        const outsidePrevious = firstLocalRank == null
          ? undefined
          : selectPrevious.get(...distinctJobIds, firstLocalRank) as QueueRankRow | undefined;
        const outsideNext = lastLocalRank == null
          ? undefined
          : selectNext.get(...distinctJobIds, lastLocalRank) as QueueRankRow | undefined;
        ranks = allocateFractionalQueueRanks(
          outsidePrevious?.queue_order ?? null,
          outsideNext?.queue_order ?? null,
          rowsToRank.length,
        );
        if (!ranks) {
          throw new Error("Queue rank space is exhausted around the requested position; retry after queue activity changes.");
        }
      }

      const minimumRankRow = db.prepare(`
        SELECT MIN(queue_order) AS minimumRank FROM DownloadQueue WHERE queue_order IS NOT NULL
      `).get() as { minimumRank?: number | null } | undefined;
      const minimumRank = minimumRankRow?.minimumRank ?? 0;
      const parkRank = db.prepare(`
        UPDATE DownloadQueue
        SET queue_order = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND command_id IS NULL
      `);
      rowsToRank.forEach((row, index) => {
        parkRank.run(minimumRank - (QUEUE_RANK_STEP * (index + 1)), row.id);
      });
      rowsToRank.forEach((row, index) => {
        parkRank.run(ranks?.[index], row.id);
      });
      return movingInRequestedOrder.length;
    })();

    notifyQueueChanged();
    return changed;
  }

  static hasOrphanClaims(): boolean {
    return db.prepare(`
      SELECT 1
      FROM DownloadQueue dq
      LEFT JOIN commands c ON c.id = dq.command_id
      WHERE dq.command_id IS NOT NULL
        AND (c.id IS NULL OR c.status IN ('completed', 'cancelled', 'failed'))
      LIMIT 1
    `).get() != null;
  }

  static hasUnstartedClaims(): boolean {
    return db.prepare(`
      SELECT 1
      FROM DownloadQueue dq
      INNER JOIN commands c ON c.id = dq.command_id
      WHERE dq.command_id IS NOT NULL
        AND c.status = 'queued'
      LIMIT 1
    `).get() != null;
  }

  static recoverOrphanClaims(): number {
    if (!this.hasOrphanClaims()) {
      return 0;
    }

    const completedOrGone = db.prepare(`
      DELETE FROM DownloadQueue
      WHERE id IN (
        SELECT dq.id
        FROM DownloadQueue dq
        LEFT JOIN commands c ON c.id = dq.command_id
        WHERE dq.command_id IS NOT NULL
          AND (c.id IS NULL OR c.status IN ('completed', 'cancelled', 'failed'))
      )
    `).run();

    return completedOrGone.changes;
  }

  /**
   * A Download* command should only exist while a slot is running it. Pause
   * (and a crash between claim and start) can leave a queued command attached
   * to a wait row; that pair then ages /health forever. Return the wait row
   * to unclaimed and delete the unused command.
   */
  static releaseUnstartedClaims(): number {
    return db.transaction(() => {
      const rows = db.prepare(`
        SELECT dq.id AS wait_id, c.id AS command_id
        FROM DownloadQueue dq
        JOIN commands c ON c.id = dq.command_id
        WHERE c.status = 'queued'
      `).all() as Array<{ wait_id: number; command_id: number }>;
      for (const row of rows) {
        db.prepare(`
          UPDATE DownloadQueue
          SET command_id = NULL, claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(row.wait_id);
        db.prepare(`
          DELETE FROM commands WHERE id = ? AND status = 'queued'
        `).run(row.command_id);
      }
      return rows.length;
    })();
  }

  private static nextAppendRank(): number {
    const row = db.prepare(`
      SELECT MAX(queue_order) AS queue_order FROM DownloadQueue
    `).get() as { queue_order?: number | null } | undefined;
    return (row?.queue_order ?? 0) + QUEUE_RANK_STEP;
  }

  /** Missing music always downloads before upgrades: a new missing download
   * lands just ahead of the first waiting upgrade instead of behind it. When
   * there is no step room left before that upgrade, the unclaimed rows from
   * there on shift back as one block inside enqueue's transaction so their
   * relative order stays intact. */
  private static nextMissingRank(): number {
    const firstUpgrade = db.prepare(`
      SELECT MIN(queue_order) AS queue_order FROM DownloadQueue
      WHERE command_id IS NULL AND json_valid(payload) AND json_extract(payload, '$.reason') = 'upgrade'
    `).get() as { queue_order?: number | null } | undefined;
    if (firstUpgrade?.queue_order == null) return this.nextAppendRank();
    const previous = db.prepare(`
      SELECT MAX(queue_order) AS queue_order FROM DownloadQueue
      WHERE command_id IS NULL AND queue_order < ?
    `).get(firstUpgrade.queue_order) as { queue_order?: number | null } | undefined;
    const rank = previous?.queue_order == null
      ? firstUpgrade.queue_order - QUEUE_RANK_STEP
      : previous.queue_order + QUEUE_RANK_STEP;
    if (rank < firstUpgrade.queue_order) return rank;
    db.prepare(`
      UPDATE DownloadQueue SET queue_order = queue_order + ?
      WHERE command_id IS NULL AND queue_order >= ?
    `).run(QUEUE_RANK_SHIFT, firstUpgrade.queue_order);
    return rank;
  }

  private static nextFrontRank(): number {
    const row = db.prepare(`
      SELECT MIN(queue_order) AS queue_order
      FROM DownloadQueue
      WHERE command_id IS NULL
    `).get() as { queue_order?: number | null } | undefined;
    if (row?.queue_order == null) {
      return this.nextAppendRank();
    }
    return row.queue_order - QUEUE_RANK_STEP;
  }
}
