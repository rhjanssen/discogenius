import { db, withSqliteWriteGate } from "../../database.js";
import { getMusicBrainzHeaders, scheduleMusicBrainzRequest } from "../mediafiles/fingerprint.js";
import { MbHttpError, parseRetryAfterMs, withBoundedMbRetry } from "../catalog/mb-transient-retry.js";
import { ProviderMatchRepository } from "../music/provider-match-repository.js";
import { claimYouTubeWatchId, parseYouTubeWatchId } from "../music/video-recording-catalog.js";
import { ProviderCatalogRepository } from "../providers/provider-catalog-repository.js";
import { parseProviderResourceIdentity } from "./provider-url-identity.js";

type MusicBrainzRecording = {
  id?: string;
  title?: string;
  disambiguation?: string | null;
  length?: number | null;
  video?: boolean | string | null;
  isrcs?: string[] | null;
  "first-release-date"?: string | null;
  "artist-credit"?: Array<{ name?: string; artist?: { id?: string; name?: string } }>;
  relations?: Array<{
    type?: string;
    "type-id"?: string;
    direction?: string;
    recording?: MusicBrainzRecording;
    url?: { resource?: string; id?: string };
  }>;
};

type BrowseRecordingsResponse = {
  "recording-count"?: number;
  "recording-offset"?: number;
  recordings?: MusicBrainzRecording[];
};

type SearchRecordingsResponse = { count?: number; recordings?: MusicBrainzRecording[] };

const MUSICBRAINZ_BASE_URL = "https://musicbrainz.org/ws/2";
const MUSICBRAINZ_PAGE_SIZE = 100;
/** The public server answers "currently busy" for seconds at a time. */
const MUSICBRAINZ_FETCH_ATTEMPTS = 4;
/** url-rels carry the YouTube and TIDAL links that become offers. */
const DETAILS = "artist-credits+isrcs+recording-rels+url-rels";
/** One request each; more new videos than this are fetched with all recordings of the artist. */
const MAX_LOOKUPS = 10;

type SyncContext = {
  artistMetadataIds: Map<string, number | null>;
  upsertRecording: { get(...params: unknown[]): unknown };
};

function nullableText(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : null;
}

function isVideoRecording(recording: MusicBrainzRecording): boolean {
  return recording.video === true || String(recording.video || "").toLowerCase() === "true";
}

function artistCredit(recording: MusicBrainzRecording): string | null {
  const names = (recording["artist-credit"] || [])
    .map((credit) => nullableText(credit.name) ?? nullableText(credit.artist?.name))
    .filter((name): name is string => Boolean(name));
  return names.length > 0 ? names.join(", ") : null;
}

/**
 * Structured recording credits for the `Recordings.credits` column —
 * `[{id, name, join_phrase}]`. This is the queryable form readers use (instead
 * of digging artist-credit out of the raw `data` blob), and the shape both the
 * recording-centric curation gather and MB-local's richer credits feed into.
 */
function structuredArtistCredits(recording: MusicBrainzRecording): string | null {
  const credits = (recording["artist-credit"] || [])
    .map((credit) => ({
      id: nullableText(credit.artist?.id) ?? "",
      name: nullableText(credit.name) ?? nullableText(credit.artist?.name) ?? "",
      join_phrase: nullableText((credit as { joinphrase?: string }).joinphrase) ?? "",
    }))
    .filter((credit) => credit.name);
  return credits.length > 0 ? JSON.stringify(credits) : null;
}

function upsertArtistMetadataForRecording(
  recording: MusicBrainzRecording,
  artistMbid: string | null,
  context: SyncContext,
): number | null {
  const normalizedArtistMbid = nullableText(artistMbid);
  if (!normalizedArtistMbid) {
    return null;
  }

  if (context.artistMetadataIds.has(normalizedArtistMbid)) {
    return context.artistMetadataIds.get(normalizedArtistMbid) ?? null;
  }

  const existing = db.prepare(`
    SELECT id
    FROM ArtistMetadata
    WHERE foreign_artist_id = ? OR mbid = ?
    LIMIT 1
  `).get(normalizedArtistMbid, normalizedArtistMbid) as { id?: number | null } | undefined;
  if (existing?.id != null) {
    const id = Number(existing.id);
    context.artistMetadataIds.set(normalizedArtistMbid, id);
    return id;
  }

  const matchingCredit = (recording["artist-credit"] || [])
    .find((credit) => nullableText(credit.artist?.id) === normalizedArtistMbid);
  const fallbackCredit = recording["artist-credit"]?.[0];
  const artistName =
    nullableText(matchingCredit?.artist?.name) ??
    nullableText(matchingCredit?.name) ??
    nullableText(fallbackCredit?.artist?.name) ??
    nullableText(fallbackCredit?.name) ??
    normalizedArtistMbid;

  db.prepare(`
    INSERT OR IGNORE INTO ArtistMetadata (
      foreign_artist_id, mbid, name, updated_at
    ) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).run(
    normalizedArtistMbid,
    normalizedArtistMbid,
    artistName,
  );

  const row = db.prepare(`
    SELECT id
    FROM ArtistMetadata
    WHERE foreign_artist_id = ? OR mbid = ?
    LIMIT 1
  `).get(normalizedArtistMbid, normalizedArtistMbid) as { id?: number | null } | undefined;

  const id = row?.id == null ? null : Number(row.id);
  context.artistMetadataIds.set(normalizedArtistMbid, id);
  return id;
}

function createSyncContext(): SyncContext {
  return {
    artistMetadataIds: new Map(),
    upsertRecording: db.prepare(`
      INSERT INTO Recordings (
        foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title,
        disambiguation, artist_credit, credits, length_ms, is_video, isrcs,
        release_date, metadata_status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'musicbrainz', CURRENT_TIMESTAMP)
      ON CONFLICT(mbid) DO UPDATE SET
        foreign_recording_id = COALESCE(Recordings.foreign_recording_id, excluded.foreign_recording_id),
        artist_metadata_id = COALESCE(Recordings.artist_metadata_id, excluded.artist_metadata_id),
        artist_mbid = COALESCE(Recordings.artist_mbid, excluded.artist_mbid),
        title = COALESCE(NULLIF(excluded.title, ''), Recordings.title),
        disambiguation = COALESCE(excluded.disambiguation, Recordings.disambiguation),
        artist_credit = COALESCE(Recordings.artist_credit, excluded.artist_credit),
        credits = COALESCE(Recordings.credits, excluded.credits),
        length_ms = COALESCE(excluded.length_ms, Recordings.length_ms),
        is_video = CASE WHEN excluded.is_video = 1 THEN 1 ELSE Recordings.is_video END,
        isrcs = COALESCE(excluded.isrcs, Recordings.isrcs),
        release_date = COALESCE(Recordings.release_date, excluded.release_date),
        metadata_status = 'musicbrainz',
        updated_at = CURRENT_TIMESTAMP
      RETURNING id
    `),
  };
}

async function fetchMusicBrainzJson<T>(path: string): Promise<T> {
  return withBoundedMbRetry(
    () => scheduleMusicBrainzRequest(async () => {
      const response = await fetch(`${MUSICBRAINZ_BASE_URL}${path}`, {
        headers: {
          Accept: "application/json",
          ...getMusicBrainzHeaders(),
        },
        signal: AbortSignal.timeout(20_000),
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new MbHttpError(
          `MusicBrainz request failed (${response.status} ${response.statusText}): ${path}`,
          response.status,
          path,
          parseRetryAfterMs(response.headers.get("retry-after")),
        );
      }

      return response.json() as Promise<T>;
    }),
    `musicbrainz video ${path}`,
    { attempts: MUSICBRAINZ_FETCH_ATTEMPTS },
  );
}

function upsertRecording(recording: MusicBrainzRecording, options: {
  artistMbid?: string | null;
  isVideo: boolean;
}, context: SyncContext): number | null {
  const recordingMbid = nullableText(recording.id);
  if (!recordingMbid) {
    return null;
  }

  const title = nullableText(recording.title) ?? recordingMbid;
  const artistMbid = nullableText(options.artistMbid);
  const artistMetadataId = upsertArtistMetadataForRecording(recording, artistMbid, context);
  const recordingArtistMbid = artistMetadataId == null ? null : artistMbid;
  const isrcs = Array.isArray(recording.isrcs)
    ? recording.isrcs.map((value) => String(value || "").trim().toUpperCase()).filter(Boolean)
    : [];
  const isrcJson = isrcs.length > 0 ? JSON.stringify(isrcs) : null;

  const row = context.upsertRecording.get(
    recordingMbid,
    recordingMbid,
    artistMetadataId,
    recordingArtistMbid,
    title,
    nullableText(recording.disambiguation),
    artistCredit(recording),
    structuredArtistCredits(recording),
    Number(recording.length || 0) > 0 ? Number(recording.length) : null,
    options.isVideo ? 1 : 0,
    isrcJson,
    nullableText(recording["first-release-date"]),
  ) as { id?: number | null } | undefined;

  let recordingId = row?.id == null ? null : Number(row.id);
  if (recordingId != null && options.isVideo) {
    for (const relation of recording.relations || []) {
      const relationType = String(relation.type || "").toLowerCase();
      if (relationType !== "free streaming" && relationType !== "streaming") continue;
      const watchId = parseYouTubeWatchId(relation.url?.resource);
      if (!watchId) continue;
      recordingId = claimYouTubeWatchId(recordingId, watchId);
    }
  }
  return recordingId;
}

function upsertMusicVideoRelations(
  video: MusicBrainzRecording,
  sourceRecordingId: number | null,
  context: SyncContext,
): void {
  const videoMbid = nullableText(video.id);
  if (!videoMbid) {
    return;
  }

  for (const relation of video.relations || []) {
    if (String(relation.type || "").toLowerCase() !== "music video" || !relation.recording?.id) {
      continue;
    }

    const targetRecording = relation.recording;
    const targetRecordingId = upsertRecording(targetRecording, {
      isVideo: isVideoRecording(targetRecording),
      artistMbid: targetRecording["artist-credit"]?.[0]?.artist?.id ?? null,
    }, context);
    const targetMbid = nullableText(targetRecording.id);
    if (!targetMbid) {
      continue;
    }

    db.prepare(`
      INSERT OR IGNORE INTO RecordingRelations (
        source_recording_id, target_recording_id, source_foreign_recording_id,
        target_foreign_recording_id, relation_type, foreign_relation_type_id, source, confidence, Data, updated_at
      ) VALUES (?, ?, ?, ?, 'music_video_for', ?, 'musicbrainz', 1, ?, CURRENT_TIMESTAMP)
    `).run(
      sourceRecordingId,
      targetRecordingId,
      videoMbid,
      targetMbid,
      nullableText(relation["type-id"]),
      JSON.stringify(relation),
    );
  }
}

/**
 * MusicBrainz often stamps the exact YouTube/TIDAL/Apple watch URL on a video
 * recording (`free streaming` / `streaming` url-rels). Provider catalog matching
 * only sees whatever `getArtistVideos` returns and may attach the studio OMV to
 * a different MB recording — leaving these URL-backed performances with zero
 * offers even when YouTube Music is connected. Pin the offer to the recording
 * that owns the URL relation.
 */
function upsertMusicBrainzVideoUrlOffers(
  video: MusicBrainzRecording,
  recordingId: number | null,
  artistMbid: string | null,
): number {
  if (recordingId == null) {
    return 0;
  }

  const title = nullableText(video.title);
  const durationMs = Number(video.length || 0) > 0 ? Math.round(Number(video.length)) : null;
  let created = 0;
  const catalog = new ProviderCatalogRepository(db);
  const matches = new ProviderMatchRepository(db);

  for (const relation of video.relations || []) {
    const relationType = String(relation.type || "").toLowerCase();
    if (relationType !== "free streaming" && relationType !== "streaming") {
      continue;
    }
    const resource = nullableText(relation.url?.resource);
    if (!resource) {
      continue;
    }
    const identity = parseProviderResourceIdentity(resource);
    if (!identity || identity.type !== "video" || !identity.id) {
      continue;
    }

    const providerVideoItemId = catalog.upsertItem({
      provider: identity.provider,
      entityType: "video",
      providerId: identity.id,
      title,
      durationMs,
      availability: "available",
      providerUrl: resource,
    });
    matches.upsertVideoMatch({
      providerVideoItemId,
      recordingId,
      decision: {
        matchState: "accepted",
        decisionSource: "automatic",
        confidence: 0.98,
        method: "musicbrainz-recording-url",
        matcherVersion: 1,
        evidence: {
          recordingMbid: nullableText(video.id),
          artistMbid: nullableText(artistMbid),
          url: resource,
          relationType,
        },
      },
    });
    created += 1;
  }

  return created;
}

async function storeVideos(artistMbid: string, videos: MusicBrainzRecording[]): Promise<void> {
  if (videos.length === 0) return;
  await withSqliteWriteGate(() => db.transaction(() => {
    const context = createSyncContext();
    for (const video of videos) {
      const recordingId = upsertRecording(video, { artistMbid, isVideo: true }, context);
      upsertMusicVideoRelations(video, recordingId, context);
      upsertMusicBrainzVideoUrlOffers(video, recordingId, artistMbid);
    }
  })(), "musicbrainz:videos");
}

/** Every video of the artist, without its relations. */
async function searchArtistVideos(artistMbid: string): Promise<MusicBrainzRecording[]> {
  const videos: MusicBrainzRecording[] = [];
  for (;;) {
    const params = new URLSearchParams({
      query: `arid:${artistMbid} AND video:true`,
      fmt: "json",
      limit: String(MUSICBRAINZ_PAGE_SIZE),
      offset: String(videos.length),
    });
    const { count = 0, recordings = [] } = await fetchMusicBrainzJson<SearchRecordingsResponse>(`/recording?${params}`);
    videos.push(...recordings);
    if (recordings.length === 0 || videos.length >= count) return videos;
  }
}

async function* browseArtistRecordings(artistMbid: string): AsyncGenerator<MusicBrainzRecording[]> {
  for (let offset = 0; ; offset += MUSICBRAINZ_PAGE_SIZE) {
    const page = await fetchMusicBrainzJson<BrowseRecordingsResponse>(
      `/recording?artist=${artistMbid}&inc=${DETAILS}&fmt=json&limit=${MUSICBRAINZ_PAGE_SIZE}&offset=${offset}`,
    );
    const recordings = page.recordings ?? [];
    yield recordings;
    if (recordings.length === 0 || offset + recordings.length >= Number(page["recording-count"] ?? 0)) return;
  }
}

export async function syncMusicBrainzVideosForArtist(artistMbid: string): Promise<number> {
  // Prefer the active catalog source when it can serve MB video recordings
  // directly (MB-local reads them straight from Postgres — no public-MB browse,
  // no 1req/s limit). Falls back to the public MB browse below when unavailable.
  try {
    const { catalogProviderRegistry } = await import("../../services/catalog/index.js");
    const active = catalogProviderRegistry.getActive();
    if (typeof active.getArtistVideoRecordings === "function") {
      const videos = (await active.getArtistVideoRecordings(artistMbid)).filter(isVideoRecording);
      await storeVideos(artistMbid, videos);
      return videos.length;
    }
  } catch (error) {
    console.warn(`[MusicBrainzVideoService] Active-source video fetch failed for ${artistMbid}; falling back to public MB:`, error);
  }

  // Browsing is the only way to get the relations of many recordings at once, but
  // it cannot leave out the audio: thousands of them for one artist. So a search
  // for the videos first, and details only of those not stored before.
  const found = await searchArtistVideos(artistMbid);
  // Only this sync stores credits; an album refresh can have stored the video without its relations.
  const known = new Set(db.prepare(`
    SELECT mbid FROM Recordings
    WHERE mbid IN (SELECT value FROM json_each(?)) AND is_video = 1 AND credits IS NOT NULL
  `).pluck().all(JSON.stringify(found.map(({ id }) => id))) as string[]);
  const isNew = (recording: MusicBrainzRecording) => isVideoRecording(recording) && !known.has(String(recording.id));
  await storeVideos(artistMbid, found.filter((recording) => !isNew(recording)));

  const missing = found.filter(isNew);
  if (missing.length > MAX_LOOKUPS) {
    for await (const page of browseArtistRecordings(artistMbid)) await storeVideos(artistMbid, page.filter(isNew));
  } else {
    for (const { id } of missing) {
      await storeVideos(artistMbid, [await fetchMusicBrainzJson<MusicBrainzRecording>(`/recording/${id}?inc=${DETAILS}&fmt=json`)]);
    }
  }
  return found.length;
}
