import type Database from "better-sqlite3";
import type { QueueListResponseContract } from "../../contracts/status.js";

export interface QueueCursor {
  /** 0 = running ('started'), 1 = pending (unclaimed or 'queued') */
  s: 0 | 1;
  /** DownloadQueue.queue_order */
  o: number;
  /** DownloadQueue.id */
  i: number;
}

export interface QueuePageQuery {
  limit: number;
  offset?: number;
  cursor?: string;
  status?: string;
  provider?: string;
  album?: string;
}

export interface WaitQueueJoinedRow {
  id: number;
  ref_key: string;
  media_kind: string;
  command_name: string;
  plan_id: number | null;
  edition_id: number | null;
  edition_title: string | null;
  edition_disambiguation: string | null;
  provider: string | null;
  provider_id: string | null;
  artist_id: string | null;
  album_id: string | null;
  title: string | null;
  artist: string | null;
  cover: string | null;
  quality: string | null;
  slot: string | null;
  wait_payload: unknown;
  queue_order: number;
  command_id: number | null;
  created_at: string;
  updated_at: string;
  command_status: string | null;
  command_payload?: unknown;
  command_progress: number | null;
  command_error: string | null;
  started_at: string | null;
  completed_at: string | null;
  command_updated_at: string | null;
}

export interface QueuePageRawResult {
  rows: WaitQueueJoinedRow[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
  queuePositionEntries: Array<[number, number]>;
}

export function encodeQueueCursor(cursor: QueueCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeQueueCursor(raw?: string | null): QueueCursor | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, "base64url").toString("utf8")) as Record<string, unknown>;
    const s = parsed.s === 0 ? 0 : parsed.s === 1 ? 1 : null;
    const o = typeof parsed.o === "number" && Number.isFinite(parsed.o) ? parsed.o : null;
    const i = typeof parsed.i === "number" && Number.isInteger(parsed.i) && parsed.i > 0 ? parsed.i : null;
    if (s === null || o === null || i === null) return null;
    return { s, o, i };
  } catch {
    return null;
  }
}

/** The plan is the one a waiting download will use when it starts: curation may have
 * replaced the plan it was queued with. */
export const WAIT_QUEUE_LIST_SQL = `
  SELECT
    dq.id,
    dq.ref_key,
    dq.media_kind,
    dq.command_name,
    COALESCE(selected.id, dq.plan_id) AS plan_id,
    dq.edition_id,
    edition.title AS edition_title,
    edition.disambiguation AS edition_disambiguation,
    dq.provider,
    dq.provider_id,
    dq.artist_id,
    dq.album_id,
    dq.title,
    dq.artist,
    dq.cover,
    dq.quality,
    dq.slot,
    dq.payload AS wait_payload,
    dq.queue_order,
    dq.command_id,
    dq.created_at,
    dq.updated_at,
    c.status AS command_status,
    c.progress AS command_progress,
    c.error AS command_error,
    c.started_at,
    c.completed_at,
    c.updated_at AS command_updated_at
  FROM DownloadQueue dq
  LEFT JOIN commands c ON c.id = dq.command_id
  LEFT JOIN AlbumEditions edition ON edition.id = dq.edition_id
  LEFT JOIN LibraryEditions selected_edition
    ON selected_edition.library_id = dq.library_id
   AND selected_edition.edition_id = dq.edition_id
  LEFT JOIN AcquisitionPlans selected
    ON selected.library_id = selected_edition.library_id
   AND selected.edition_id = selected_edition.edition_id
   AND selected.plan_key = selected_edition.preferred_plan_key
   AND selected.provider = dq.provider
`;

function normalizeStatusFilter(status?: string): "all" | "queued" | "started" | "empty" {
  const normalized = String(status || "").trim().toLowerCase();
  if (!normalized || normalized === "all") return "all";
  if (normalized === "queued") return "queued";
  if (normalized === "started" || normalized === "downloading") return "started";
  if (normalized === "completed" || normalized === "failed" || normalized === "cancelled") return "empty";
  return "all";
}

function buildFilterClauses(params: QueuePageQuery): { sql: string; bindParams: Record<string, unknown>; hasFilter: boolean } {
  const clauses: string[] = [];
  const bindParams: Record<string, unknown> = {};
  const provider = String(params.provider || "").trim();
  const album = String(params.album || "").trim();

  if (provider) {
    clauses.push("LOWER(dq.provider) = LOWER(@provider)");
    bindParams.provider = provider;
  }
  if (album) {
    clauses.push("dq.album_id = @album");
    bindParams.album = album;
  }

  return {
    sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "",
    bindParams,
    hasFilter: clauses.length > 0,
  };
}

export function attachStartedCommandPayloads(database: Database.Database, rows: WaitQueueJoinedRow[]): void {
  const commandIds = [...new Set(
    rows
      .filter((row) => row.command_status === "started" && row.command_id != null)
      .map((row) => Number(row.command_id)),
  )];
  if (commandIds.length === 0) return;
  const marks = commandIds.map(() => "?").join(",");
  const payloads = database.prepare(`
    SELECT id, payload FROM commands WHERE id IN (${marks})
  `).all(...commandIds) as Array<{ id: number; payload: unknown }>;
  const byId = new Map(payloads.map((row) => [Number(row.id), row.payload]));
  for (const row of rows) {
    if (row.command_id != null) {
      row.command_payload = byId.get(Number(row.command_id)) ?? null;
    }
  }
}

function computePendingPositions(
  database: Database.Database,
  rows: WaitQueueJoinedRow[],
  hasFilter: boolean,
): Array<[number, number]> {
  const pendingUnclaimed = rows.filter(
    (row) => row.command_status !== "started" && row.command_id == null,
  );
  if (pendingUnclaimed.length === 0) {
    return [];
  }

  if (!hasFilter) {
    // Unfiltered pending rows on the page are contiguous in (queue_order, id).
    // Compute the anchor position once using idx_download_queue_unclaimed_order
    // instead of running N correlated subqueries.
    const first = pendingUnclaimed[0];
    const anchor = database.prepare(`
      SELECT COUNT(*) AS pos
      FROM DownloadQueue ahead
      WHERE ahead.command_id IS NULL
        AND (
          ahead.queue_order < ?
          OR (ahead.queue_order = ? AND ahead.id <= ?)
        )
    `).get(first.queue_order, first.queue_order, first.id) as { pos?: number } | undefined;
    const basePos = Number(anchor?.pos || 1);
    return pendingUnclaimed.map((row, index) => [Number(row.id), basePos + index]);
  }

  // Filtered pages are typically small; bound per-row lookups.
  const targetRows = pendingUnclaimed.slice(0, 25);
  const ids = targetRows.map((r) => Number(r.id));
  const idPlaceholders = ids.map(() => "?").join(",");
  const posRows = database.prepare(`
    SELECT
      page.id,
      (
        SELECT COUNT(*)
        FROM DownloadQueue ahead
        WHERE ahead.command_id IS NULL
          AND (
            ahead.queue_order < page.queue_order
            OR (ahead.queue_order = page.queue_order AND ahead.id <= page.id)
          )
      ) AS queuePosition
    FROM DownloadQueue page
    WHERE page.id IN (${idPlaceholders})
  `).all(...ids) as Array<{ id: number; queuePosition: number }>;

  return posRows.map((row) => [Number(row.id), Number(row.queuePosition)]);
}

export function readQueuePage(database: Database.Database, params: QueuePageQuery): QueuePageRawResult {
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(params.limit) || 100)));
  const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
  const statusFilter = normalizeStatusFilter(params.status);

  if (statusFilter === "empty") {
    return {
      rows: [],
      total: 0,
      limit,
      offset,
      hasMore: false,
      nextCursor: null,
      queuePositionEntries: [],
    };
  }

  const filter = buildFilterClauses(params);
  const cursor = decodeQueueCursor(params.cursor);
  const fetchLimit = limit + 1;

  const hasQueuedCommands = statusFilter !== "started"
    && database.prepare("SELECT 1 FROM commands WHERE status = 'queued' LIMIT 1").get() != null;

  const runningCount = statusFilter === "queued"
    ? 0
    : Number((database.prepare(`
      SELECT COUNT(*) AS n
      FROM commands c
      JOIN DownloadQueue dq ON dq.command_id = c.id
      WHERE c.status = 'started'${filter.sql}
    `).get(filter.bindParams) as { n?: number } | undefined)?.n || 0);

  let pendingCount = 0;
  if (statusFilter !== "started") {
    const unclaimedCount = Number((database.prepare(`
      SELECT COUNT(*) AS n
      FROM DownloadQueue dq
      WHERE dq.command_id IS NULL${filter.sql}
    `).get(filter.bindParams) as { n?: number } | undefined)?.n || 0);
    const queuedCommandCount = hasQueuedCommands
      ? Number((database.prepare(`
        SELECT COUNT(*) AS n
        FROM commands c
        JOIN DownloadQueue dq ON dq.command_id = c.id
        WHERE c.status = 'queued'${filter.sql}
      `).get(filter.bindParams) as { n?: number } | undefined)?.n || 0)
      : 0;
    pendingCount = unclaimedCount + queuedCommandCount;
  }
  const total = runningCount + pendingCount;

  const selectedIds: number[] = [];

  // 1. Running rows (status = 'started')
  if (statusFilter !== "queued" && runningCount > 0 && (!cursor || cursor.s === 0)) {
    const runningKeyset = cursor
      ? "AND (dq.queue_order > @cursorOrder OR (dq.queue_order = @cursorOrder AND dq.id > @cursorId))"
      : "";
    const runningRows = database.prepare(`
      SELECT dq.id
      FROM commands c
      JOIN DownloadQueue dq ON dq.command_id = c.id
      WHERE c.status = 'started'${filter.sql} ${runningKeyset}
      ORDER BY dq.queue_order ASC, dq.id ASC
      LIMIT @fetchLimit ${cursor ? "" : "OFFSET @offset"}
    `).all({
      ...filter.bindParams,
      fetchLimit,
      ...(cursor ? { cursorOrder: cursor.o, cursorId: cursor.i } : { offset }),
    }) as Array<{ id: number }>;
    for (const row of runningRows) {
      selectedIds.push(Number(row.id));
    }
  }

  // 2. Pending rows (unclaimed DownloadQueue rows + rare queued command rows)
  const remaining = fetchLimit - selectedIds.length;
  if (remaining > 0 && statusFilter !== "started" && pendingCount > 0) {
    const pendingKeyset = cursor && cursor.s === 1
      ? "AND (dq.queue_order > @cursorOrder OR (dq.queue_order = @cursorOrder AND dq.id > @cursorId))"
      : "";
    const pendingOffset = cursor ? 0 : Math.max(0, offset - runningCount);

    if (!hasQueuedCommands) {
      // Common path: all pending items are unclaimed rows in DownloadQueue,
      // served directly from idx_download_queue_unclaimed_order.
      const pendingRows = database.prepare(`
        SELECT dq.id
        FROM DownloadQueue dq
        WHERE dq.command_id IS NULL${filter.sql} ${pendingKeyset}
        ORDER BY dq.queue_order ASC, dq.id ASC
        LIMIT @remaining ${cursor ? "" : "OFFSET @pendingOffset"}
      `).all({
        ...filter.bindParams,
        remaining,
        ...(cursor ? { cursorOrder: cursor.o, cursorId: cursor.i } : { pendingOffset }),
      }) as Array<{ id: number }>;
      for (const row of pendingRows) {
        selectedIds.push(Number(row.id));
      }
    } else {
      const branchLimit = pendingOffset + remaining;
      const unclaimedRows = database.prepare(`
        SELECT dq.id, dq.queue_order
        FROM DownloadQueue dq
        WHERE dq.command_id IS NULL${filter.sql} ${pendingKeyset}
        ORDER BY dq.queue_order ASC, dq.id ASC
        LIMIT @branchLimit
      `).all({
        ...filter.bindParams,
        branchLimit,
        ...(cursor && cursor.s === 1 ? { cursorOrder: cursor.o, cursorId: cursor.i } : {}),
      }) as Array<{ id: number; queue_order: number }>;
      const queuedRows = database.prepare(`
        SELECT dq.id, dq.queue_order
        FROM commands c
        JOIN DownloadQueue dq ON dq.command_id = c.id
        WHERE c.status = 'queued'${filter.sql} ${pendingKeyset}
        ORDER BY dq.queue_order ASC, dq.id ASC
        LIMIT @branchLimit
      `).all({
        ...filter.bindParams,
        branchLimit,
        ...(cursor && cursor.s === 1 ? { cursorOrder: cursor.o, cursorId: cursor.i } : {}),
      }) as Array<{ id: number; queue_order: number }>;

      const merged = [...unclaimedRows, ...queuedRows].sort(
        (a, b) => (a.queue_order - b.queue_order) || (a.id - b.id),
      );
      for (const row of merged.slice(pendingOffset, pendingOffset + remaining)) {
        selectedIds.push(Number(row.id));
      }
    }
  }

  let rows: WaitQueueJoinedRow[] = [];
  if (selectedIds.length > 0) {
    const idPlaceholders = selectedIds.map(() => "?").join(",");
    const fetched = database.prepare(`
      ${WAIT_QUEUE_LIST_SQL}
      WHERE dq.id IN (${idPlaceholders})
    `).all(...selectedIds) as WaitQueueJoinedRow[];
    const byId = new Map(fetched.map((row) => [Number(row.id), row]));
    rows = selectedIds
      .map((id) => byId.get(id))
      .filter((row): row is WaitQueueJoinedRow => row != null);
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  attachStartedCommandPayloads(database, pageRows);

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow
    ? encodeQueueCursor({
      s: lastRow.command_status === "started" ? 0 : 1,
      o: Number(lastRow.queue_order),
      i: Number(lastRow.id),
    })
    : null;

  const queuePositionEntries = computePendingPositions(database, pageRows, filter.hasFilter);

  return {
    rows: pageRows,
    total,
    limit,
    offset,
    hasMore,
    nextCursor,
    queuePositionEntries,
  };
}

export type { QueueListResponseContract };
