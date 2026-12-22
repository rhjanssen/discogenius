import { db } from "../../database.js";
import { FILE_HISTORY_EVENTS, type FileHistoryEvent, type FileHistoryResponseContract } from "../../contracts/history.js";
import { appEvents, AppEvent } from "./app-events.js";

export const HISTORY_EVENT_TYPES = {
  Unknown: "Unknown",
  Grabbed: "Grabbed",
  TrackFileImported: "TrackFileImported",
  DownloadFailed: "DownloadFailed",
  TrackFileDeleted: "TrackFileDeleted",
  TrackFileRenamed: "TrackFileRenamed",
  AlbumImportIncomplete: "AlbumImportIncomplete",
  DownloadImported: "DownloadImported",
  TrackFileRetagged: "TrackFileRetagged",
  DownloadIgnored: "DownloadIgnored",
} as const;

export type HistoryEventType = typeof HISTORY_EVENT_TYPES[keyof typeof HISTORY_EVENT_TYPES];

type HistoryEventData = Record<string, unknown>;

export type RecordHistoryEventInput = {
  artistId?: number | string | null;
  albumId?: number | string | null;
  mediaId?: number | string | null;
  libraryFileId?: number | string | null;
  eventType: HistoryEventType;
  quality?: string | null;
  sourceTitle?: string | null;
  data?: HistoryEventData | null;
};

export type HistoryEventFeedItem = {
  id: number;
  eventType: HistoryEventType;
  sourceTitle: string | null;
  date: string;
};

function toNullableText(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const text = String(value).trim();
  if (!text) {
    return null;
  }

  return text;
}

export function recordHistoryEvent(input: RecordHistoryEventInput): number {
  const dataJson = input.data === undefined || input.data === null ? null : JSON.stringify(input.data);

  const result = db.prepare(`
    INSERT INTO history_events (
      artist_id,
      album_id,
      media_id,
      library_file_id,
      event_type,
      quality,
      source_title,
      data
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    toNullableText(input.artistId),
    toNullableText(input.albumId),
    toNullableText(input.mediaId),
    toNullableText(input.libraryFileId),
    input.eventType,
    input.quality ?? null,
    input.sourceTitle ?? null,
    dataJson,
  );

  const id = Number(result.lastInsertRowid || 0);
  appEvents.emit(AppEvent.HISTORY_ADDED, {
    id,
    eventType: input.eventType,
    artistId: input.artistId ?? null,
    albumId: input.albumId ?? null,
    mediaId: input.mediaId ?? null,
    libraryFileId: input.libraryFileId ?? null,
    sourceTitle: input.sourceTitle ?? null,
  });

  return id;
}

const FILE_EVENT_TYPES: Record<FileHistoryEvent, HistoryEventType> = {
  imported: HISTORY_EVENT_TYPES.TrackFileImported,
  renamed: HISTORY_EVENT_TYPES.TrackFileRenamed,
  deleted: HISTORY_EVENT_TYPES.TrackFileDeleted,
};

type FileEventRow = {
  id: number;
  event: FileHistoryEvent;
  title: string | null;
  path: string | null;
  previous_path: string | null;
  replacement_path: string | null;
  was_missing: number | null;
  quality: string | null;
  date: string;
};

/** What happened to files in the library, newest first. */
export function listFileHistory(options: {
  events: readonly FileHistoryEvent[];
  limit: number;
  offset: number;
}): FileHistoryResponseContract {
  const events = options.events.length > 0 ? options.events : FILE_HISTORY_EVENTS;
  const rows = db.prepare(`
    SELECT
      history.id,
      kind.key AS event,
      history.source_title AS title,
      COALESCE(history.data ->> 'importedPath', history.data ->> 'toPath', history.data ->> 'deletedPath') AS path,
      history.data ->> 'fromPath' AS previous_path,
      history.data ->> 'replacementPath' AS replacement_path,
      history.data ->> 'missing' AS was_missing,
      history.quality,
      strftime('%Y-%m-%dT%H:%M:%SZ', history.date) AS date
    FROM json_each(?) kind
    JOIN history_events history ON history.id IN (
      SELECT id FROM history_events
      WHERE event_type = kind.value
      ORDER BY date DESC, id DESC
      LIMIT ?
    )
    ORDER BY history.date DESC, history.id DESC
    LIMIT ? OFFSET ?
  `).all(
    JSON.stringify(Object.fromEntries(events.map((event) => [event, FILE_EVENT_TYPES[event]]))),
    options.offset + options.limit + 1,
    options.limit + 1,
    options.offset,
  ) as FileEventRow[];

  return {
    items: rows.slice(0, options.limit).map((row) => ({
      id: row.id,
      event: row.event,
      title: row.title,
      path: row.path,
      previousPath: row.previous_path,
      replacementPath: row.replacement_path,
      wasMissing: row.was_missing === 1,
      quality: row.quality,
      date: row.date,
    })),
    hasMore: rows.length > options.limit,
  };
}

export function countHistoryEvents(): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM history_events").get() as { count?: number } | undefined;
  return Number(row?.count || 0);
}

export function listHistoryEventFeedItems(limit: number, offset: number): HistoryEventFeedItem[] {
  const normalizedLimit = Math.max(1, limit);
  const normalizedOffset = Math.max(0, offset);

  const rows = db.prepare(`
    SELECT id, event_type, source_title, date
    FROM history_events
    ORDER BY date DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(normalizedLimit, normalizedOffset) as Array<{
    id: number;
    event_type: HistoryEventType;
    source_title: string | null;
    date: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    eventType: row.event_type,
    sourceTitle: row.source_title,
    date: row.date,
  }));
}
