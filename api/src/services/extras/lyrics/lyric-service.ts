import fs from "fs";
import { db, withSqliteWriteGate } from "../../../database.js";
import { isSpatialAudioQuality } from "../../../utils/spatial-audio.js";
import { resolveStoredLibraryPath } from "../../mediafiles/library-paths.js";
import { streamingProviderManager } from "../../providers/index.js";
import type { ProviderLyrics } from "../../providers/streaming-provider.js";
import { LyricFileService, type LyricFileRow } from "./lyric-file-service.js";
import { classifyLyricsForSidecar } from "./lyric-sidecar.js";

export type ResolvedLyrics = {
  text: string;
  subtitles: string;
  provider: string;
  lyricsProvider?: string | null;
  matchType: "exact" | "shared_from_related_recording";
  sourceProviderId?: string | null;
  sourceFileId?: number | null;
};

type ProviderTrackLyricsRow = {
  provider: string;
  id: string;
  artist_id: string | null;
  album_id: string | null;
  title: string;
  track_number: number | null;
  volume_number: number | null;
  duration: number | null;
  quality: string | null;
  mbid: string | null;
  type: string | null;
  release_group_mbid: string | null;
  release_mbid: string | null;
  track_mbid: string | null;
  recording_mbid: string | null;
  recording_id: number | null;
};

function nullableText(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : null;
}

function normalizeTitle(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*(atmos|spatial|360\s*ra|dolby)[^)]*\)/gi, " ")
    .replace(/\[[^\]]*(atmos|spatial|360\s*ra|dolby)[^\]]*\]/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function durationDelta(left: number | null, right: number | null): number {
  const a = Number(left || 0);
  const b = Number(right || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.abs(a - b);
}

function providerLyricsToResolved(
  provider: string,
  lyrics: ProviderLyrics,
  matchType: ResolvedLyrics["matchType"],
  sourceProviderId: string,
): ResolvedLyrics {
  const classified = classifyLyricsForSidecar(lyrics);
  return {
    text: classified?.text || "",
    subtitles: classified?.subtitles || "",
    provider,
    lyricsProvider: lyrics.provider || null,
    matchType,
    sourceProviderId,
  };
}

function lyricFileToResolved(
  provider: string,
  row: LyricFileRow,
  matchType: ResolvedLyrics["matchType"],
  sourceProviderId?: string | null,
): ResolvedLyrics | null {
  const resolvedPath = resolveStoredLibraryPath({
    filePath: row.file_path,
    libraryRoot: row.library_root,
    relativePath: row.relative_path,
  });

  if (!fs.existsSync(resolvedPath)) {
    return null;
  }

  const content = fs.readFileSync(resolvedPath, "utf-8");
  if (!content.trim()) {
    return null;
  }

  // Do not infer synchronization from `.lrc` alone. Older downloaders could
  // emit timestamp-free content under that extension; classifying the actual
  // content keeps cached sidecars and embedded tags semantically correct.
  const classified = classifyLyricsForSidecar({
    subtitles: content,
    text: content,
  });
  if (!classified) return null;

  return {
    text: classified.text,
    subtitles: classified.subtitles,
    provider: row.provider || provider,
    lyricsProvider: null,
    matchType,
    sourceProviderId: sourceProviderId ?? row.provider_id ?? null,
    sourceFileId: row.id,
  };
}

const PROVIDER_TRACK_COLUMNS = `
      pi.provider,
      CAST(pi.provider_id AS TEXT) AS id,
      CAST(pi_artist.mbid AS TEXT) AS artist_id,
      CAST(pi_group.mbid AS TEXT) AS album_id,
      COALESCE(pi_track.title, pi_recording.title, pi.title) AS title,
      pi_track.position AS track_number,
      pi_track.medium_position AS volume_number,
      COALESCE(ROUND(pi.duration_ms / 1000.0), ROUND(pi_recording.length_ms / 1000.0)) AS duration,
      COALESCE(pi_variant.provider_quality_label, pi_variant.quality_class) AS quality,
      pi_recording.mbid AS mbid,
      pi.entity_type AS type,
      pi_group.mbid AS release_group_mbid,
      pi_release.mbid AS release_mbid,
      pi_track.mbid AS track_mbid,
      pi_recording.mbid AS recording_mbid,
      pi_match.recording_id
`;

const PROVIDER_TRACK_JOINS = `
  LEFT JOIN ProviderTrackMatches pi_match
    ON pi_match.id = (
      SELECT candidate_match.id
      FROM ProviderTrackMatches candidate_match
      WHERE candidate_match.provider_track_item_id = pi.id
        AND candidate_match.match_state = 'accepted'
        AND candidate_match.recording_id = (
          SELECT CASE
            WHEN COUNT(DISTINCT agreed_match.recording_id) = 1
            THEN MAX(agreed_match.recording_id)
          END
          FROM ProviderTrackMatches agreed_match
          WHERE agreed_match.provider_track_item_id = pi.id
            AND agreed_match.match_state = 'accepted'
        )
      ORDER BY
        CASE WHEN candidate_match.track_id IS NULL THEN 1 ELSE 0 END,
        CASE candidate_match.decision_source WHEN 'manual' THEN 0 ELSE 1 END,
        candidate_match.confidence DESC,
        candidate_match.updated_at DESC
      LIMIT 1
    )
  LEFT JOIN ProviderEditionMembers pi_member
    ON pi_member.id = pi_match.provider_edition_member_id
  LEFT JOIN ProviderEditionMatches pi_release_match
    ON pi_release_match.id = pi_match.provider_edition_match_id
   AND pi_release_match.match_state = 'accepted'
   AND pi_release_match.edition_id = (
     SELECT CASE
       WHEN COUNT(DISTINCT agreed_release_match.edition_id) = 1
       THEN MAX(agreed_release_match.edition_id)
     END
     FROM ProviderTrackMatches agreed_track_match
     JOIN ProviderEditionMatches agreed_release_match
       ON agreed_release_match.id = agreed_track_match.provider_edition_match_id
      AND agreed_release_match.match_state = 'accepted'
     WHERE agreed_track_match.provider_track_item_id = pi.id
       AND agreed_track_match.match_state = 'accepted'
   )
  LEFT JOIN Tracks pi_track
    ON pi_track.id = pi_match.track_id
   AND pi_track.id = (
     SELECT CASE
       WHEN COUNT(DISTINCT agreed_track.track_id) = 1
       THEN MAX(agreed_track.track_id)
     END
     FROM ProviderTrackMatches agreed_track
     WHERE agreed_track.provider_track_item_id = pi.id
       AND agreed_track.match_state = 'accepted'
       AND agreed_track.track_id IS NOT NULL
   )
  LEFT JOIN Recordings pi_recording ON pi_recording.id = pi_match.recording_id
  LEFT JOIN AlbumEditions pi_release ON pi_release.id = pi_release_match.edition_id
  LEFT JOIN Albums pi_group ON pi_group.id = pi_release.release_group_id
  LEFT JOIN ArtistMetadata pi_artist
    ON pi_artist.id = COALESCE(
      pi_group.artist_metadata_id,
      pi_recording.artist_metadata_id
    )
  LEFT JOIN ProviderItemAudioVariants pi_variant
    ON pi_variant.id = (
      SELECT candidate_variant.id
      FROM ProviderItemAudioVariants candidate_variant
      WHERE candidate_variant.provider_item_id = pi.id
        AND LOWER(COALESCE(candidate_variant.availability, 'unknown')) != 'unavailable'
      ORDER BY
        CASE candidate_variant.quality_class
          WHEN 'lossless' THEN 0
          WHEN 'hires-lossless' THEN 1
          WHEN 'lossy' THEN 2
          WHEN 'spatial' THEN 3
          ELSE 4
        END,
        candidate_variant.id
      LIMIT 1
    )
`;

function loadProviderTrack(provider: string, providerMediaId: string | number): ProviderTrackLyricsRow | null {
  const row = db.prepare(`
    SELECT ${PROVIDER_TRACK_COLUMNS}
    FROM ProviderItems pi
    ${PROVIDER_TRACK_JOINS}
    WHERE pi.provider = ?
      AND pi.provider_id = CAST(? AS TEXT)
      AND pi.entity_type = 'track'
    ORDER BY pi.updated_at DESC
    LIMIT 1
  `).get(provider, String(providerMediaId)) as ProviderTrackLyricsRow | undefined;

  return row ?? null;
}

function getProviderItemRecordingId(provider: string, providerMediaId: string): number | null {
  const row = db.prepare(`
    SELECT CASE
      WHEN COUNT(DISTINCT track_match.recording_id) = 1
      THEN MAX(track_match.recording_id)
    END AS recording_id
    FROM ProviderItems item
    JOIN ProviderTrackMatches track_match
      ON track_match.provider_track_item_id = item.id
     AND track_match.match_state = 'accepted'
    WHERE item.provider = ?
      AND item.entity_type = 'track'
      AND item.provider_id = CAST(? AS TEXT)
  `).get(provider, providerMediaId) as { recording_id?: number | null } | undefined;

  return row?.recording_id == null ? null : Number(row.recording_id);
}

function getRecordingIdForMedia(provider: string, media: ProviderTrackLyricsRow): number | null {
  if (media.recording_id != null) {
    return Number(media.recording_id);
  }

  const foreignRecordingId = nullableText(media.mbid);
  if (foreignRecordingId) {
    const row = db.prepare(`
      SELECT id
      FROM Recordings
      WHERE foreign_recording_id = ? OR mbid = ?
      LIMIT 1
    `).get(foreignRecordingId, foreignRecordingId) as { id?: number | null } | undefined;
    if (row?.id != null) {
      return Number(row.id);
    }
  }

  return getProviderItemRecordingId(provider, media.id);
}

function loadLyricFileForMedia(provider: string, media: ProviderTrackLyricsRow): LyricFileRow | null {
  return LyricFileService.findByProviderTrack(provider, media.id);
}

function loadLyricFileForForeignRecording(foreignRecordingId: string | null): LyricFileRow | null {
  if (!foreignRecordingId) {
    return null;
  }

  return LyricFileService.findByForeignRecording(foreignRecordingId);
}

function candidateScore(media: ProviderTrackLyricsRow, candidate: ProviderTrackLyricsRow): number {
  let score = 0;
  if (nullableText(media.mbid) && nullableText(candidate.mbid) === nullableText(media.mbid)) {
    score -= 200;
  }
  if (media.release_group_mbid && candidate.release_group_mbid === media.release_group_mbid) {
    score -= 40;
  }
  if (!isSpatialAudioQuality(candidate.quality) && isSpatialAudioQuality(media.quality)) {
    score -= 20;
  }
  if (Number(candidate.track_number || 0) === Number(media.track_number || 0)) {
    score -= 10;
  }
  if (Number(candidate.volume_number || 1) === Number(media.volume_number || 1)) {
    score -= 4;
  }
  score += Math.min(durationDelta(media.duration, candidate.duration), 30);
  return score;
}

function sameRecordingCandidate(media: ProviderTrackLyricsRow, candidate: ProviderTrackLyricsRow): boolean {
  const mediaRecordingMbid = nullableText(media.mbid);
  const candidateRecordingMbid = nullableText(candidate.mbid);
  const sameTrackNumber = media.track_number == null
    || candidate.track_number == null
    || Number(media.track_number) === Number(candidate.track_number);
  const sameVolume = media.volume_number == null
    || candidate.volume_number == null
    || Number(media.volume_number) === Number(candidate.volume_number);
  const fuzzySame = normalizeTitle(candidate.title) === normalizeTitle(media.title)
    && sameTrackNumber
    && sameVolume
    && durationDelta(media.duration, candidate.duration) <= 12;

  if (mediaRecordingMbid && candidateRecordingMbid) {
    if (candidateRecordingMbid === mediaRecordingMbid) {
      return true;
    }
    // Stereo and Atmos mixes are distinct MusicBrainz recordings but share
    // lyrical content. Allow sharing only for a stereo↔spatial pair with a
    // matching title/position/duration — never across unrelated MBIDs.
    const spatialPair = isSpatialAudioQuality(media.quality) !== isSpatialAudioQuality(candidate.quality);
    return spatialPair && fuzzySame;
  }

  return fuzzySame;
}

/**
 * Provider tracks with the same words, the nearest first: every offer of this
 * recording, and the stereo or Atmos version, which is a recording of its own
 * with the same title.
 */
function findRelatedTracks(media: ProviderTrackLyricsRow): ProviderTrackLyricsRow[] {
  const recordingIds = new Set<number>();
  if (media.recording_id != null) recordingIds.add(media.recording_id);
  const title = normalizeTitle(media.title);
  if (title && media.artist_id) {
    const recordings = db.prepare("SELECT id, title FROM Recordings WHERE artist_mbid = ? AND is_video = 0")
      .all(media.artist_id) as Array<{ id: number; title: string }>;
    for (const recording of recordings) if (normalizeTitle(recording.title) === title) recordingIds.add(recording.id);
  }

  const rows = db.prepare(`
    SELECT ${PROVIDER_TRACK_COLUMNS}
    FROM ProviderItems pi
    ${PROVIDER_TRACK_JOINS}
    WHERE pi.id IN (
        SELECT provider_track_item_id FROM ProviderTrackMatches
        WHERE recording_id IN (SELECT value FROM json_each(?)) AND match_state = 'accepted'
      )
      AND pi.entity_type = 'track'
  `).all(JSON.stringify([...recordingIds])) as ProviderTrackLyricsRow[];

  return rows
    .filter((row) => !(row.provider === media.provider && row.id === media.id) && sameRecordingCandidate(media, row))
    .sort((left, right) => candidateScore(media, left) - candidateScore(media, right)
      || streamingProviderManager.getProviderPreferenceRank(left.provider)
        - streamingProviderManager.getProviderPreferenceRank(right.provider));
}

/**
 * Provider tracks that definitively have no lyrics (the provider answered
 * "none", not an error), so retag/import/refresh passes stop asking again.
 * Positive results persist as sidecar files and LyricFiles rows; this only
 * remembers absence. In memory: bounded, and a restart simply re-asks once.
 */
export const PROVIDER_LYRICS_MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RELATED_TRACKS_ASKED = 8;
const PROVIDER_LYRICS_MISS_MAX_ENTRIES = 50_000;
const providerLyricsMisses = new Map<string, number>();

function providerLyricsMissKey(providerId: string, providerMediaId: string): string {
  return `${providerId}:${providerMediaId}`;
}

function rememberProviderLyricsMiss(key: string, now: number): void {
  providerLyricsMisses.delete(key);
  providerLyricsMisses.set(key, now + PROVIDER_LYRICS_MISS_TTL_MS);
  while (providerLyricsMisses.size > PROVIDER_LYRICS_MISS_MAX_ENTRIES) {
    const oldest = providerLyricsMisses.keys().next().value;
    if (oldest === undefined) break;
    providerLyricsMisses.delete(oldest);
  }
}

export function resetProviderLyricsMissesForTests(): void {
  providerLyricsMisses.clear();
}

export async function fetchProviderLyrics(providerId: string, providerMediaId: string, now = Date.now()): Promise<ProviderLyrics | null> {
  const key = providerLyricsMissKey(providerId, providerMediaId);
  const missUntil = providerLyricsMisses.get(key);
  if (missUntil !== undefined) {
    if (missUntil > now) return null;
    providerLyricsMisses.delete(key);
  }
  let lyrics: ProviderLyrics | null;
  try {
    const provider = streamingProviderManager.getStreamingProvider(providerId);
    lyrics = await provider.getLyrics?.(providerMediaId) ?? null;
  } catch {
    // Transient (network, session): not evidence of absence, ask again later.
    return null;
  }
  if (!lyrics?.subtitles && !lyrics?.text) {
    rememberProviderLyricsMiss(key, now);
    return null;
  }
  return lyrics;
}

async function recordSharedLyricsRelation(provider: string, media: ProviderTrackLyricsRow, sourceMedia: ProviderTrackLyricsRow): Promise<void> {
  if (media.provider === sourceMedia.provider && media.id === sourceMedia.id) {
    return;
  }

  const targetRecordingId = getRecordingIdForMedia(provider, media);
  const sourceRecordingId = getRecordingIdForMedia(sourceMedia.provider, sourceMedia);
  const targetForeignRecordingId = nullableText(media.mbid);
  const sourceForeignRecordingId = nullableText(sourceMedia.mbid);

  if (!targetRecordingId && !sourceRecordingId && !targetForeignRecordingId && !sourceForeignRecordingId) {
    return;
  }

  await withSqliteWriteGate(() => db.prepare(`
    INSERT OR IGNORE INTO RecordingRelations (
      source_recording_id,
      target_recording_id,
      source_foreign_recording_id,
      target_foreign_recording_id,
      relation_type, source, confidence,
      updated_at
    ) VALUES (?, ?, ?, ?, 'same_lyrical_content', 'discogenius', 0.92, CURRENT_TIMESTAMP)
  `).run(
    sourceRecordingId,
    targetRecordingId,
    sourceForeignRecordingId,
    targetForeignRecordingId,
  ), "lyrics:shared-relation");
}

/**
 * Lyrics for one provider track: indexed lyric files for it or a related
 * recording first, then the provider's lyrics endpoint. `network: false`
 * answers from the database only; no lyric there means no lyrics.
 */
export async function getLyricsForProviderMedia(
  providerMediaId: string | number,
  requestedProvider?: string | null,
  options: { network?: boolean } = {},
): Promise<ResolvedLyrics | null> {
  const network = options.network !== false;
  const provider = String(requestedProvider || "").trim()
    || streamingProviderManager.getDefaultStreamingProvider().id;
  const media = loadProviderTrack(provider, providerMediaId);
  if (!media) {
    return null;
  }

  const exactFile = loadLyricFileForMedia(provider, media)
    ?? loadLyricFileForForeignRecording(nullableText(media.mbid));
  const exactResolved = exactFile ? lyricFileToResolved(provider, exactFile, "exact", media.id) : null;
  if (exactResolved) {
    return exactResolved;
  }

  const related = findRelatedTracks(media);
  for (const candidate of related) {
    const file = loadLyricFileForMedia(candidate.provider, candidate)
      ?? loadLyricFileForForeignRecording(nullableText(candidate.mbid));
    const lyrics = file ? lyricFileToResolved(candidate.provider, file, "shared_from_related_recording", candidate.id) : null;
    if (lyrics) {
      await recordSharedLyricsRelation(provider, media, candidate);
      return lyrics;
    }
  }
  if (!network) return null;

  const exactLyrics = await fetchProviderLyrics(provider, media.id);
  if (exactLyrics) {
    return providerLyricsToResolved(provider, exactLyrics, "exact", media.id);
  }

  const lyricProviders = new Set(streamingProviderManager.getAllStreamingProviders()
    .filter((candidate) => candidate.capabilities.lyrics && typeof candidate.getLyrics === "function")
    .map(({ id }) => id));
  for (const candidate of related.filter((track) => lyricProviders.has(track.provider)).slice(0, RELATED_TRACKS_ASKED)) {
    const lyrics = await fetchProviderLyrics(candidate.provider, candidate.id);
    if (lyrics) {
      await recordSharedLyricsRelation(provider, media, candidate);
      return providerLyricsToResolved(candidate.provider, lyrics, "shared_from_related_recording", candidate.id);
    }
  }

  return null;
}
