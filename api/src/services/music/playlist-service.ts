import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  PLAYLIST_SHELVES,
  type PlaylistCategory,
  type PlaylistContract,
  type PlaylistDetailContract,
  type PlaylistDownloadMode,
  type PlaylistKey,
  type PlaylistShelfKind,
  type PlaylistShelvesContract,
  type PlaylistTrackContract,
} from "../../contracts/playlists.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { getConfigSection } from "../config/config.js";
import { cleanFileName } from "../config/naming.js";
import { runRead } from "../database/read-workers.js";
import {
  albumCoverLocalUrl,
  configuredArtworkPreference,
  imageContainerFromImagesColumn,
  mediaCoverProxyUrl,
} from "../metadata/media-cover-service.js";
import { providerItemAvailableSql } from "../download/offer-availability.js";
import { ProviderArtistIdentityService } from "../metadata/provider-artist-identity-service.js";
import {
  matchProviderAlbumToReleaseGroup,
  type MusicBrainzReleaseGroupForMatching,
} from "../metadata/provider-release-group-matcher.js";
import { servarrMetadata } from "../metadata/servarr-metadata.js";
import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";
import { identifyProviderArtist } from "../providers/followed-artists-import.js";
import { streamingProviderManager } from "../providers/index.js";
import type { ProviderImportSource, ProviderTrack, StreamingProvider } from "../providers/streaming-provider.js";
import { writeFileAtomic } from "../mediafiles/media-file-rewrite.js";
import { isRecycleBinPath } from "../mediafiles/recycle-bin.js";
import { SharedRead } from "../../utils/shared-read.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { AlbumCommandService } from "./album-command-service.js";
import { monitorArtistAndQueueIntake } from "./artist-monitoring.js";
import { recordingsCompatible } from "./coverage-identity.js";
import { loadCoverageUnitsForRecordings } from "./coverage-identity-repository.js";
import { DISCOVER_PLAYLISTS } from "./discover-service.js";
import { audioLibraries, findTrackOffer, queueTrackDownload } from "./track-download-service.js";

const COVER_SIZE = 320;
const SHELVES_FRESH_FOR_MS = 10 * 60 * 1000;
const PLAYLIST_FOLDER = "Playlists";
/** Playlists that Discogenius makes itself, next to those of the streaming services. */
const OWN_PLAYLISTS = { id: "discogenius", name: "Discogenius" };
/** The favorites are one list per service; it has no id there. */
const FAVORITES_ID = "all";
const WORK_SLICE_MS = 25;

type PlaylistRow = {
  id: number;
  provider: string;
  category: PlaylistCategory;
  list_id: string;
  title: string;
  image: string | null;
  file_path: string | null;
  synced_at: string | null;
  sync_error: string | null;
  download_mode: PlaylistDownloadMode;
};

type TrackRow = {
  position: number;
  provider_track_id: string;
  title: string;
  artist_name: string;
  artist_provider_id: string;
  album_title: string;
  isrc: string | null;
  duration: number;
  recording_id: number | null;
  requested: "track" | "artist" | null;
  /** At the service or the Cover Art Archive. */
  cover: string | null;
};

const withStatus = (status: number, message: string) => Object.assign(new Error(message), { status });

function playlistProvider(id: string): StreamingProvider & Required<Pick<StreamingProvider, "getTracksForImportSource">> {
  const provider = streamingProviderManager.getAllStreamingProviders().find((candidate) => candidate.id === id);
  if (!provider?.getTracksForImportSource) throw withStatus(404, "This service has no playlists.");
  if (provider.isAuthenticated && !provider.isAuthenticated()) throw withStatus(409, `Connect ${provider.name} to read its playlists.`);
  return provider as StreamingProvider & Required<Pick<StreamingProvider, "getTracksForImportSource">>;
}

const playlistSourceName = (id: string) =>
  [OWN_PLAYLISTS, ...streamingProviderManager.getAllStreamingProviders()].find((source) => source.id === id)?.name ?? id;

function findFollowed({ provider, category, listId }: PlaylistKey): PlaylistRow | undefined {
  return db.prepare("SELECT * FROM Playlists WHERE provider = ? AND category = ? AND list_id = ?")
    .get(provider, category, listId) as PlaylistRow | undefined;
}

type OfferedPlaylist = Omit<PlaylistContract, "followed"> & { shelf: PlaylistShelfKind };
const playlistsByProvider = new Map<string, { playlists: OfferedPlaylist[]; staleAt: number }>();

/** Looking at every artist takes long, and the lists change once a week. */
const libraryMixes = new SharedRead(SHELVES_FRESH_FOR_MS, () => runRead("libraryMixes"));

/** All of our own lists, without those still being made; or only the one asked for, which is waited for. */
async function ownPlaylists(asked?: string): Promise<OfferedPlaylist[]> {
  const own = { provider: OWN_PLAYLISTS.id, category: "mix" } as const;
  const lists = asked ? DISCOVER_PLAYLISTS.filter(({ listId }) => listId === asked) : DISCOVER_PLAYLISTS;
  const mixes = asked && lists.length ? []
    : (await libraryMixes.latest()).map((mix): OfferedPlaylist => ({ ...own, ...mix, trackCount: null, shelf: "library" }));
  if (!getConfigSection("metadata").enable_discovery) return mixes;
  const discovered = await Promise.all(lists.map(async ({ listId, title, shelf, read }): Promise<OfferedPlaylist[]> => {
    const tracks = await read(asked !== undefined);
    return tracks?.length
      ? [{ ...own, listId, title, shelf, image: tracks.find(({ cover }) => cover)?.cover ?? null, trackCount: tracks.length }]
      : [];
  }));
  return [...mixes, ...discovered.flat()];
}

/** The services serve their covers themselves; ours come from the library or from the Cover Art Archive. */
const cardImage = ({ provider, image }: { provider: string; image: string | null }) =>
  provider === OWN_PLAYLISTS.id ? mediaCoverProxyUrl(image) ?? image : image;

async function providerPlaylists(provider: StreamingProvider): Promise<OfferedPlaylist[]> {
  const known = playlistsByProvider.get(provider.id);
  if (known && known.staleAt > Date.now()) return known.playlists;
  let sources: ProviderImportSource[];
  try {
    sources = await provider.listImportSources?.() ?? [];
  } catch (error) {
    if (known) return known.playlists;
    throw error;
  }
  const playlists = sources.flatMap(({ category, label, lists = [], summary }): OfferedPlaylist[] => {
    if (category === "favorite-tracks") {
      if (summary?.itemCount === 0) return [];
      return [{
        provider: provider.id, category, listId: FAVORITES_ID, title: label, shelf: "own",
        image: summary?.image ?? null, trackCount: summary?.itemCount ?? null,
      }];
    }
    if (category !== "playlist" && category !== "mix") return [];
    return lists.map((list) => ({
      provider: provider.id,
      category,
      listId: list.id,
      title: list.title,
      image: list.image ?? null,
      trackCount: list.itemCount ?? null,
      shelf: category === "playlist" ? "own" : list.personal ? "for-you" : "featured",
    }));
  });
  playlistsByProvider.set(provider.id, { playlists, staleAt: Date.now() + SHELVES_FRESH_FOR_MS });
  return playlists;
}

/** Every playlist the connected services offer, sorted by what it is and not by who has it. */
export async function getPlaylistShelves(): Promise<PlaylistShelvesContract> {
  const providers = streamingProviderManager.getAllStreamingProviders()
    .filter((provider) => provider.getTracksForImportSource && (!provider.isAuthenticated || provider.isAuthenticated()));
  const sources = [{ ...OWN_PLAYLISTS, playlists: () => ownPlaylists() }, ...providers.map((provider) => ({
    name: provider.name, playlists: () => providerPlaylists(provider),
  }))];
  const answers = await Promise.allSettled(sources.map(({ playlists }) => playlists()));
  const unavailable: string[] = [];
  const offered: OfferedPlaylist[] = [];
  answers.forEach((answer, index) => {
    if (answer.status === "rejected") {
      console.warn(`[Playlists] ${sources[index].name} did not list its playlists:`, answer.reason instanceof Error ? answer.reason.message : answer.reason);
      unavailable.push(sources[index].name);
      return;
    }
    offered.push(...answer.value);
  });
  const followedKeys = new Set(
    (db.prepare("SELECT provider, category, list_id FROM Playlists").all() as Array<{
      provider: string; category: PlaylistCategory; list_id: string;
    }>).map((row) => `${row.provider}\0${row.category}\0${row.list_id}`),
  );
  const shelves = PLAYLIST_SHELVES.map((kind) => ({
    kind,
    playlists: offered.filter(({ shelf }) => shelf === kind)
      .map(({ shelf: _, ...playlist }) => ({
        ...playlist,
        image: cardImage(playlist),
        followed: followedKeys.has(`${playlist.provider}\0${playlist.category}\0${playlist.listId}`),
      })),
  }));
  return { unavailable, shelves: shelves.filter(({ playlists }) => playlists.length) };
}

export function getFollowedPlaylists(): PlaylistContract[] {
  const rows = db.prepare(`
    SELECT playlist.*, (SELECT COUNT(*) FROM PlaylistTracks track WHERE track.playlist_id = playlist.id) AS track_count
    FROM Playlists playlist ORDER BY playlist.title COLLATE NOCASE
  `).all() as Array<PlaylistRow & { track_count: number }>;
  return rows.map((row) => ({
    provider: row.provider,
    category: row.category,
    listId: row.list_id,
    title: row.title,
    image: cardImage(row),
    trackCount: row.track_count,
    followed: true,
  }));
}

async function offeredPlaylist(key: PlaylistKey): Promise<OfferedPlaylist> {
  const playlists = key.provider === OWN_PLAYLISTS.id ? await ownPlaylists(key.listId) : await providerPlaylists(playlistProvider(key.provider));
  const playlist = playlists.find((candidate) => candidate.category === key.category && candidate.listId === key.listId);
  if (!playlist) throw withStatus(404, "The service does not offer this playlist any more.");
  return playlist;
}

type LookupTrack = Omit<TrackRow, "recording_id" | "position" | "requested" | "cover">;

export interface ResolvedAudioFile {
  id: number;
  recordingId: number;
  filePath: string;
  isSpatial: boolean;
}

interface TrackFileCandidateRow {
  id: number;
  recording_id: number;
  file_path: string;
  is_spatial: number;
}

function isBetterTrackFile(candidate: ResolvedAudioFile, current: ResolvedAudioFile | undefined): boolean {
  if (!current) return true;
  if (candidate.isSpatial !== current.isSpatial) return !candidate.isSpatial;
  return candidate.id < current.id;
}

/**
 * Resolve the best on-disk audio file for each requested recording, preferring
 * stereo over spatial and falling back to sibling recordings in the same
 * coverage unit when no direct file exists.
 */
export function resolveBestAudioFilesByRecording(
  recordingIds: Iterable<number>,
  options?: { libraryId?: number },
): Map<number, ResolvedAudioFile> {
  const uniqueRecordingIds = [...new Set(
    [...recordingIds].map(Number).filter((id) => Number.isFinite(id) && id > 0),
  )];
  const bestFileByRecording = new Map<number, ResolvedAudioFile>();
  if (uniqueRecordingIds.length === 0) return bestFileByRecording;

  const libraryId = options?.libraryId;
  const libraryClause = libraryId !== undefined ? " AND file.library_id = ?" : "";

  const loadFilesForRecordings = (ids: readonly number[]): ResolvedAudioFile[] => {
    if (ids.length === 0) return [];
    const encoded = jsonList(ids);
    const stmt = db.prepare(`
      SELECT
        file.id,
        file.recording_id,
        file.file_path,
        CASE WHEN EXISTS (
          SELECT 1 FROM json_each(COALESCE(profile.allowed_source_formats, '[]')) allowed
          WHERE allowed.value = 'spatial'
        ) THEN 1 ELSE 0 END AS is_spatial
      FROM TrackFiles file
      JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
      LEFT JOIN quality_profiles profile ON profile.id = library.quality_profile_id
      WHERE file.recording_id IN ${SQL_JSON_LIST}
        AND file.file_class = 'audio'
        AND file.missing_since IS NULL${libraryClause}
    `);
    const rows = (libraryId !== undefined ? stmt.all(encoded, libraryId) : stmt.all(encoded)) as TrackFileCandidateRow[];
    return rows
      .filter((row) => !isRecycleBinPath(row.file_path))
      .map((row) => ({
        id: Number(row.id),
        recordingId: Number(row.recording_id),
        filePath: row.file_path,
        isSpatial: row.is_spatial === 1,
      }));
  };

  for (const candidate of loadFilesForRecordings(uniqueRecordingIds)) {
    const current = bestFileByRecording.get(candidate.recordingId);
    if (isBetterTrackFile(candidate, current)) bestFileByRecording.set(candidate.recordingId, candidate);
  }

  const missingRecordingIds = uniqueRecordingIds.filter((recordingId) => !bestFileByRecording.has(recordingId));
  if (missingRecordingIds.length === 0) return bestFileByRecording;

  const missingJson = jsonList(missingRecordingIds);
  const artistIds = db.prepare(`
    SELECT artist_metadata_id AS artist_id
    FROM Recordings
    WHERE id IN ${SQL_JSON_LIST} AND artist_metadata_id IS NOT NULL
    UNION
    SELECT artist_id
    FROM RecordingArtistCredits
    WHERE recording_id IN ${SQL_JSON_LIST}
  `).pluck().all(missingJson, missingJson) as number[];
  const releaseGroupIds = db.prepare(`
    SELECT DISTINCT edition.release_group_id
    FROM Tracks track
    JOIN AlbumEditions edition ON edition.id = track.album_edition_id
    WHERE track.recording_id IN ${SQL_JSON_LIST}
  `).pluck().all(missingJson) as number[];

  const candidateRecordingIds = new Set<number>();
  if (artistIds.length > 0) {
    const artistJson = jsonList(artistIds);
    const byPrimaryArtistStmt = db.prepare(`
      SELECT DISTINCT file.recording_id
      FROM Recordings recording
      JOIN TrackFiles file ON file.recording_id = recording.id
      JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
      WHERE recording.artist_metadata_id IN ${SQL_JSON_LIST}
        AND recording.is_video = 0
        AND file.file_class = 'audio'
        AND file.missing_since IS NULL${libraryClause}
    `);
    const primaryRows = (
      libraryId !== undefined ? byPrimaryArtistStmt.all(artistJson, libraryId) : byPrimaryArtistStmt.all(artistJson)
    ) as Array<{ recording_id: number }>;
    for (const row of primaryRows) candidateRecordingIds.add(Number(row.recording_id));

    const byCreditStmt = db.prepare(`
      SELECT DISTINCT file.recording_id
      FROM RecordingArtistCredits credit
      JOIN Recordings recording ON recording.id = credit.recording_id
      JOIN TrackFiles file ON file.recording_id = credit.recording_id
      JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
      WHERE credit.artist_id IN ${SQL_JSON_LIST}
        AND recording.is_video = 0
        AND file.file_class = 'audio'
        AND file.missing_since IS NULL${libraryClause}
    `);
    const creditRows = (
      libraryId !== undefined ? byCreditStmt.all(artistJson, libraryId) : byCreditStmt.all(artistJson)
    ) as Array<{ recording_id: number }>;
    for (const row of creditRows) candidateRecordingIds.add(Number(row.recording_id));
  }
  if (releaseGroupIds.length > 0) {
    const rgJson = jsonList(releaseGroupIds);
    const byReleaseGroupStmt = db.prepare(`
      SELECT DISTINCT file.recording_id
      FROM TrackFiles file
      JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
      WHERE file.release_group_id IN ${SQL_JSON_LIST}
        AND file.recording_id IS NOT NULL
        AND file.file_class = 'audio'
        AND file.missing_since IS NULL${libraryClause}
    `);
    const rgRows = (
      libraryId !== undefined ? byReleaseGroupStmt.all(rgJson, libraryId) : byReleaseGroupStmt.all(rgJson)
    ) as Array<{ recording_id: number }>;
    for (const row of rgRows) candidateRecordingIds.add(Number(row.recording_id));
  }

  const siblingFiles = new Map<number, ResolvedAudioFile>();
  const extraRecordingIds: number[] = [];
  for (const recordingId of candidateRecordingIds) {
    const alreadyLoaded = bestFileByRecording.get(recordingId);
    if (alreadyLoaded) siblingFiles.set(recordingId, alreadyLoaded);
    else extraRecordingIds.push(recordingId);
  }
  for (const candidate of loadFilesForRecordings(extraRecordingIds)) {
    const current = siblingFiles.get(candidate.recordingId);
    if (isBetterTrackFile(candidate, current)) siblingFiles.set(candidate.recordingId, candidate);
  }
  if (siblingFiles.size === 0) return bestFileByRecording;

  const { unitByRecording } = loadCoverageUnitsForRecordings(
    db,
    [...missingRecordingIds, ...siblingFiles.keys()],
    { singleVersionsAreDuplicates: getConfigSection("filtering").skip_single_versions === true },
  );
  const bestFileByUnit = new Map<number, ResolvedAudioFile>();
  for (const [recordingId, candidate] of siblingFiles) {
    const unitId = unitByRecording.get(recordingId);
    if (!unitId) continue;
    const current = bestFileByUnit.get(unitId);
    if (isBetterTrackFile(candidate, current)) bestFileByUnit.set(unitId, candidate);
  }
  for (const missingId of missingRecordingIds) {
    const unitId = unitByRecording.get(missingId);
    const resolved = unitId ? bestFileByUnit.get(unitId) : undefined;
    if (resolved) bestFileByRecording.set(missingId, resolved);
  }

  return bestFileByRecording;
}

function loadDownloadedAndMonitored(ids: Iterable<number>): { downloaded: Set<number>; monitored: Set<number> } {
  const unique = [...new Set(ids)];
  const downloaded = new Set<number>();
  const monitored = new Set<number>();
  if (unique.length === 0) return { downloaded, monitored };
  const encoded = jsonList(unique);
  for (const id of db.prepare(`
    SELECT DISTINCT file.recording_id
    FROM Libraries library
    CROSS JOIN TrackFiles file INDEXED BY idx_track_files_library_recording
      ON file.library_id = library.id
     AND file.recording_id IN ${SQL_JSON_LIST}
    WHERE library.enabled = 1
      AND file.file_class = 'audio'
      AND file.missing_since IS NULL
  `).pluck().all(encoded) as number[]) downloaded.add(Number(id));
  for (const id of db.prepare(`
    SELECT DISTINCT track.recording_id
    FROM Tracks track
    JOIN LibraryEditions monitored_edition ON monitored_edition.edition_id = track.album_edition_id
    JOIN Libraries library ON library.id = monitored_edition.library_id AND library.enabled = 1
    WHERE track.recording_id IN ${SQL_JSON_LIST}
  `).pluck().all(encoded) as number[]) monitored.add(Number(id));
  return { downloaded, monitored };
}

/** What MusicBrainz calls the artists of a service: "a-ha" has another hyphen there. */
function matchedArtistNames(provider: string, providerArtistIds: string[]): Map<string, string> {
  const unique = [...new Set(providerArtistIds.filter(Boolean))];
  return new Map((db.prepare(`
    SELECT item.provider_id, artist.name
    FROM ProviderItems item
    JOIN ProviderArtistMatches match ON match.provider_artist_item_id = item.id AND match.match_state = 'accepted'
    JOIN ArtistMetadata artist ON artist.id = match.artist_id
    WHERE item.provider = ? AND item.entity_type = 'artist' AND item.provider_id IN ${SQL_JSON_LIST}
  `).raw().all(provider, jsonList(unique)) as Array<[string, string]>));
}

/**
 * The recording in the catalogue that each track is: what the matcher decided
 * for the track or for its ISRC, else a recording of the artist with the same
 * title, version and length. MusicBrainz can have the same music more than
 * once; then the one you have goes first, and after that the one you want.
 */
function findRecordings(tracks: LookupTrack[], provider: string): Array<number | null> {
  if (tracks.length === 0) return [];
  const allProviders = streamingProviderManager.getAllStreamingProviders().map(({ id }) => id);
  const byProviderTrackId = new Map<string, number[]>();
  const byIsrc = new Map<string, number[]>();
  const listedByMbid = new Map<string, { id: number; length_ms: number | null }>();

  // On our own lists a track goes by the id of its recording.
  if (provider === OWN_PLAYLISTS.id) {
    const mbids = [...new Set(tracks.map((track) => track.provider_track_id).filter(Boolean))];
    if (mbids.length > 0) {
      const rows = db.prepare(
        `SELECT mbid, id, length_ms FROM Recordings WHERE mbid IN ${SQL_JSON_LIST}`,
      ).all(jsonList(mbids)) as Array<{ mbid: string; id: number; length_ms: number | null }>;
      for (const row of rows) listedByMbid.set(row.mbid, { id: Number(row.id), length_ms: row.length_ms });
    }
  } else {
    const trackIds = [...new Set(tracks.map((track) => track.provider_track_id).filter(Boolean))];
    if (trackIds.length > 0) {
      const rows = db.prepare(`
        SELECT item.provider_id, match.recording_id
        FROM ProviderItems item
        JOIN ProviderTrackMatches match ON match.provider_track_item_id = item.id AND match.match_state = 'accepted'
        WHERE item.provider = ? AND item.entity_type = 'track' AND item.provider_id IN ${SQL_JSON_LIST}
      `).all(provider, jsonList(trackIds)) as Array<{ provider_id: string; recording_id: number }>;
      for (const row of rows) {
        const list = byProviderTrackId.get(row.provider_id) ?? [];
        list.push(Number(row.recording_id));
        byProviderTrackId.set(row.provider_id, list);
      }
    }
  }

  const isrcs = [...new Set(tracks.map((track) => track.isrc).filter((value): value is string => Boolean(value)))];
  if (isrcs.length > 0 && allProviders.length > 0) {
    const rows = db.prepare(`
      SELECT item.isrc, match.recording_id
      FROM ProviderItems item
      JOIN ProviderTrackMatches match
        ON match.provider_track_item_id = item.id AND match.match_state = 'accepted' AND match.method = 'external_id'
      WHERE item.provider IN ${SQL_JSON_LIST} AND item.entity_type = 'track' AND item.isrc IN ${SQL_JSON_LIST}
    `).all(jsonList(allProviders), jsonList(isrcs)) as Array<{ isrc: string; recording_id: number }>;
    for (const row of rows) {
      const list = byIsrc.get(row.isrc) ?? [];
      list.push(Number(row.recording_id));
      byIsrc.set(row.isrc, list);
    }
  }

  const matchedPerTrack: number[][] = tracks.map((track) => {
    const seen = new Set<number>();
    for (const id of byProviderTrackId.get(track.provider_track_id) ?? []) seen.add(id);
    if (track.isrc) {
      for (const id of byIsrc.get(track.isrc) ?? []) seen.add(id);
    }
    const listed = listedByMbid.get(track.provider_track_id);
    if (listed) seen.add(listed.id);
    return [...seen];
  });

  const initialIds = new Set(matchedPerTrack.flat());
  const { downloaded, monitored } = loadDownloadedAndMonitored(initialIds);

  // Skip same-artist scans when an exact/ISRC/MBID match already has a file:
  // no fuzzy candidate can outrank a downloaded recording.
  type PendingSameArtist = { index: number; lengthMs: number; title: string };
  const pendingByArtist = new Map<string, { name: string; entries: PendingSameArtist[] }>();
  const canonicalNames = matchedArtistNames(provider, tracks.map((track) => track.artist_provider_id));
  for (let i = 0; i < tracks.length; i += 1) {
    if (matchedPerTrack[i].some((id) => downloaded.has(id))) continue;
    const lengthMs = tracks[i].duration * 1000 || (listedByMbid.get(tracks[i].provider_track_id)?.length_ms ?? 0);
    const artistName = canonicalNames.get(tracks[i].artist_provider_id) ?? tracks[i].artist_name;
    if (lengthMs <= 0 || !artistName) continue;
    const key = artistName.toLowerCase();
    const bucket = pendingByArtist.get(key) ?? { name: artistName, entries: [] };
    bucket.entries.push({ index: i, lengthMs, title: tracks[i].title });
    pendingByArtist.set(key, bucket);
  }

  const similarPerTrack: number[][] = tracks.map(() => []);
  if (pendingByArtist.size > 0) {
    const artistNames: string[] = [];
    let globalMinLen = Number.POSITIVE_INFINITY;
    let globalMaxLen = 0;
    for (const { name, entries } of pendingByArtist.values()) {
      artistNames.push(name);
      for (const entry of entries) {
        if (entry.lengthMs < globalMinLen) globalMinLen = entry.lengthMs;
        if (entry.lengthMs > globalMaxLen) globalMaxLen = entry.lengthMs;
      }
    }
    const minLen = globalMinLen * 0.97;
    const maxLen = globalMaxLen * 1.03;
    const candidateRows = db.prepare(`
      SELECT DISTINCT
        artist.name AS artistName,
        recording.id AS recordingId,
        recording.title,
        recording.disambiguation,
        recording.length_ms AS lengthMs
      FROM json_each(?) wanted
      CROSS JOIN ArtistMetadata artist INDEXED BY idx_artist_metadata_name
        ON artist.name COLLATE NOCASE = wanted.value
      CROSS JOIN RecordingArtistCredits credit
        ON credit.artist_id = artist.id
      CROSS JOIN Recordings recording
        ON recording.id = credit.recording_id
      WHERE recording.is_video = 0
        AND recording.length_ms BETWEEN ? AND ?
    `).all(jsonList(artistNames), minLen, maxLen) as Array<{
      artistName: string;
      recordingId: number;
      title: string;
      disambiguation: string | null;
      lengthMs: number;
    }>;

    const recordingsByArtist = new Map<string, Array<{
      recordingId: number;
      title: string;
      disambiguation: string | null;
      lengthMs: number;
    }>>();
    for (const row of candidateRows) {
      const key = row.artistName.toLowerCase();
      const bucket = recordingsByArtist.get(key);
      if (bucket) bucket.push(row);
      else recordingsByArtist.set(key, [row]);
    }

    const newCandidateIds = new Set<number>();
    for (const [key, { entries }] of pendingByArtist) {
      const artistRecordings = recordingsByArtist.get(key);
      if (!artistRecordings || artistRecordings.length === 0) continue;
      for (const entry of entries) {
        const low = entry.lengthMs * 0.97;
        const high = entry.lengthMs * 1.03;
        const wanted = { recordingId: 0, title: entry.title, lengthMs: entry.lengthMs };
        for (const recording of artistRecordings) {
          if (recording.lengthMs < low || recording.lengthMs > high) continue;
          if (recordingsCompatible(wanted, recording).compatible) {
            const id = Number(recording.recordingId);
            similarPerTrack[entry.index].push(id);
            if (!initialIds.has(id)) newCandidateIds.add(id);
          }
        }
      }
    }
    if (newCandidateIds.size > 0) {
      const extra = loadDownloadedAndMonitored(newCandidateIds);
      for (const id of extra.downloaded) downloaded.add(id);
      for (const id of extra.monitored) monitored.add(id);
    }
  }

  return tracks.map((_, i) => {
    const candidates = [...new Set([...matchedPerTrack[i], ...similarPerTrack[i]])];
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    let best = candidates[0];
    let bestRank = (downloaded.has(best) ? 2 : 0) + (monitored.has(best) ? 1 : 0);
    for (let j = 1; j < candidates.length; j += 1) {
      const id = candidates[j];
      const rank = (downloaded.has(id) ? 2 : 0) + (monitored.has(id) ? 1 : 0);
      if (rank > bestRank) {
        best = id;
        bestRank = rank;
      }
    }
    return best;
  });
}

/** Lets other requests go first when a slice of work has taken its time. */
function sliceWork(): () => Promise<void> {
  let start = performance.now();
  return async () => {
    if (performance.now() - start < WORK_SLICE_MS) return;
    await yieldToEventLoop();
    start = performance.now();
  };
}

async function readTracks(key: PlaylistKey): Promise<TrackRow[]> {
  const discovered = key.provider === OWN_PLAYLISTS.id && DISCOVER_PLAYLISTS.find(({ listId }) => listId === key.listId);
  if (discovered) {
    const items = await discovered.read() ?? [];
    const lookups = items.map((track) => ({
      provider_track_id: track.recordingMbid,
      title: track.title,
      artist_name: track.artistName,
      artist_provider_id: track.artistMbid,
      album_title: track.albumTitle,
      isrc: null,
      duration: Math.round(track.durationMs / 1000),
    }));
    const recordingIds = findRecordings(lookups, key.provider);
    return lookups.map((row, index) => ({
      ...row,
      position: index + 1,
      recording_id: recordingIds[index],
      requested: null,
      cover: items[index].cover,
    }));
  }
  if (key.provider === OWN_PLAYLISTS.id) {
    return (await runRead("libraryMix", key.listId) ?? []).map((track, index) => ({
      position: index + 1,
      provider_track_id: track.recordingMbid,
      title: track.title,
      artist_name: track.artistName,
      artist_provider_id: track.artistMbid,
      album_title: track.albumTitle,
      isrc: null,
      duration: Math.round(track.durationMs / 1000),
      recording_id: track.recordingId,
      requested: null,
      cover: null,
    }));
  }
  const provider = playlistProvider(key.provider);
  const listed = await provider.getTracksForImportSource({
    category: key.category,
    listId: key.category === "favorite-tracks" ? undefined : key.listId,
  });
  const titleOf = ({ title, version }: ProviderTrack) =>
    version && !title.toLowerCase().includes(version.toLowerCase()) ? `${title} (${version.replace(/^\((.*)\)$/, "$1")})` : title;
  const rows: Array<LookupTrack & { cover: string | null }> = [];
  const pause = sliceWork();
  for (const track of listed) {
    if (track.isVideo || !track.title) continue;
    await pause();
    const imageId = track.album.cover;
    // Some services give an address, others an id to make one from.
    const cover = imageId ? await provider.getArtworkUrl?.({ entityType: "album", imageId, size: COVER_SIZE }) ?? imageId : null;
    rows.push({
      provider_track_id: track.providerId,
      title: titleOf(track),
      artist_name: track.artist.name,
      artist_provider_id: track.artist.providerId,
      album_title: track.album.title,
      isrc: track.isrc ?? null,
      duration: Math.round(track.duration),
      cover,
    });
  }
  const recordingIds = findRecordings(rows, key.provider);
  return rows.map((row, index) => ({
    ...row,
    position: index + 1,
    recording_id: recordingIds[index],
    requested: null,
  }));
}

/** The artists in your library that the service's artists were matched with. */
function followedArtists(provider: string, providerArtistIds: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const unique = [...new Set(providerArtistIds.filter(Boolean))];
  if (unique.length === 0) return result;
  if (provider === OWN_PLAYLISTS.id) {
    const rows = db.prepare(`
      SELECT artist.mbid AS key, artist.mbid AS mbid
      FROM ArtistMetadata artist
      JOIN LibraryArtists followed ON followed.artist_metadata_id = artist.id
      WHERE artist.mbid IN ${SQL_JSON_LIST}
    `).all(jsonList(unique)) as Array<{ key: string; mbid: string }>;
    for (const row of rows) result.set(row.key, row.mbid);
    return result;
  }
  const rows = db.prepare(`
    SELECT item.provider_id AS key, artist.mbid AS mbid
    FROM ProviderItems item
    JOIN ProviderArtistMatches match ON match.provider_artist_item_id = item.id AND match.match_state = 'accepted'
    JOIN LibraryArtists followed ON followed.artist_metadata_id = match.artist_id
    JOIN ArtistMetadata artist ON artist.id = match.artist_id
    WHERE item.provider = ? AND item.entity_type = 'artist' AND item.provider_id IN ${SQL_JSON_LIST}
  `).all(provider, jsonList(unique)) as Array<{ key: string; mbid: string }>;
  for (const row of rows) {
    if (!result.has(row.key)) result.set(row.key, row.mbid);
  }
  return result;
}

type AlbumCandidateRow = {
  recordingId: number;
  albumMbid: string;
  albumTitle: string;
  albumImages: string | null;
  trackMbid: string;
  artistMbid: string | null;
  lengthMs: number | null;
  monitored: number;
  firstReleaseDate: string | null;
};

function pickBestAlbum(candidates: AlbumCandidateRow[], wantedTitle: string): AlbumCandidateRow | undefined {
  if (candidates.length === 0) return undefined;
  const target = wantedTitle.toLowerCase();
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (candidate.monitored !== best.monitored) {
      if (candidate.monitored > best.monitored) best = candidate;
      continue;
    }
    const candidateTitleMatch = Number(candidate.albumTitle.toLowerCase() === target);
    const bestTitleMatch = Number(best.albumTitle.toLowerCase() === target);
    if (candidateTitleMatch !== bestTitleMatch) {
      if (candidateTitleMatch > bestTitleMatch) best = candidate;
      continue;
    }
    const candidateMissingDate = candidate.firstReleaseDate == null ? 1 : 0;
    const bestMissingDate = best.firstReleaseDate == null ? 1 : 0;
    if (candidateMissingDate !== bestMissingDate) {
      if (candidateMissingDate < bestMissingDate) best = candidate;
      continue;
    }
    if (candidate.firstReleaseDate != null && best.firstReleaseDate != null && candidate.firstReleaseDate < best.firstReleaseDate) {
      best = candidate;
    }
  }
  return best;
}

function describeTracks(provider: string, tracks: TrackRow[]): PlaylistTrackContract[] {
  if (tracks.length === 0) return [];
  const recordingIds = [...new Set(tracks.map((track) => track.recording_id).filter((id): id is number => id !== null))];
  const albumsByRecording = new Map<number, AlbumCandidateRow[]>();
  const bestFilesByRecording = resolveBestAudioFilesByRecording(recordingIds);
  if (recordingIds.length > 0) {
    const encoded = jsonList(recordingIds);
    const rows = db.prepare(`
      SELECT recording.id AS recordingId, album.mbid AS albumMbid, album.title AS albumTitle, album.images AS albumImages, track.mbid AS trackMbid,
        COALESCE(recording.artist_mbid, album.artist_mbid) AS artistMbid, recording.length_ms AS lengthMs,
        EXISTS (
          SELECT 1
          FROM LibraryEditions monitored
          JOIN Libraries library ON library.id = monitored.library_id AND library.enabled = 1
          WHERE monitored.edition_id = edition.id
        ) AS monitored, album.first_release_date AS firstReleaseDate
      FROM Recordings recording
      JOIN Tracks track ON track.recording_id = recording.id
      JOIN AlbumEditions edition ON edition.id = track.album_edition_id
      JOIN Albums album ON album.id = edition.release_group_id
      WHERE recording.id IN ${SQL_JSON_LIST}
    `).all(encoded) as AlbumCandidateRow[];
    for (const row of rows) {
      const id = Number(row.recordingId);
      const bucket = albumsByRecording.get(id) ?? [];
      bucket.push({ ...row, recordingId: id });
      albumsByRecording.set(id, bucket);
    }
  }

  const chosenAlbums = tracks.map((track) =>
    track.recording_id === null
      ? undefined
      : pickBestAlbum(albumsByRecording.get(track.recording_id) ?? [], track.album_title),
  );
  const unresolvedArtistIds = tracks
    .filter((_, index) => !chosenAlbums[index])
    .map((track) => track.artist_provider_id);
  const followedByProviderId = followedArtists(provider, unresolvedArtistIds);
  const artworkPreference = chosenAlbums.some(Boolean) ? configuredArtworkPreference() : "canonical";
  const coverByAlbumMbid = new Map<string, string | null>();
  const albumCover = (album: AlbumCandidateRow) => {
    if (!coverByAlbumMbid.has(album.albumMbid)) {
      coverByAlbumMbid.set(album.albumMbid, albumCoverLocalUrl({
        albumMbid: album.albumMbid,
        images: imageContainerFromImagesColumn(album.albumImages),
        skipStoredImageLookup: true,
        artworkPreference,
      }));
    }
    return coverByAlbumMbid.get(album.albumMbid) ?? null;
  };

  return tracks.map((track, index) => {
    const album = chosenAlbums[index];
    const isDownloaded = track.recording_id !== null && bestFilesByRecording.has(track.recording_id);
    return {
      position: track.position,
      providerTrackId: track.provider_track_id,
      title: track.title,
      artistName: track.artist_name,
      providerArtistId: track.artist_provider_id,
      artistMbid: album ? album.artistMbid : followedByProviderId.get(track.artist_provider_id) ?? null,
      albumTitle: album?.albumTitle ?? track.album_title,
      albumMbid: album?.albumMbid ?? null,
      trackMbid: album?.trackMbid ?? null,
      cover: album ? albumCover(album) : mediaCoverProxyUrl(track.cover),
      duration: track.duration || Math.round((album?.lengthMs ?? 0) / 1000),
      state: !album ? "unknown" : isDownloaded ? "downloaded" : album.monitored ? "wanted" : "available",
    };
  });
}

/** The catalogue grows between two refreshes, for one when you add an artist of the playlist. */
function recogniseNewMusic(provider: string, tracks: TrackRow[]): TrackRow[] {
  const unknown = tracks.filter((track) => track.recording_id === null);
  if (unknown.length === 0) return tracks;
  const resolved = findRecordings(unknown, provider);
  unknown.forEach((track, index) => {
    track.recording_id = resolved[index];
  });
  return tracks;
}

type UnresolvedPlaylistTrackRow = LookupTrack & {
  playlist_id: number;
  position: number;
  provider: string;
};

/**
 * Resolve followed playlist tracks whose recording_id is still NULL (for example
 * after importing a previously unknown artist) and persist non-null matches.
 */
export async function relinkUnresolvedPlaylistTracks(): Promise<number> {
  const unresolved = db.prepare(`
    SELECT
      pt.playlist_id,
      pt.position,
      p.provider,
      pt.provider_track_id,
      pt.title,
      pt.artist_name,
      pt.artist_provider_id,
      pt.album_title,
      pt.isrc,
      pt.duration
    FROM PlaylistTracks pt
    JOIN Playlists p ON p.id = pt.playlist_id
    WHERE pt.recording_id IS NULL
    ORDER BY p.provider, pt.playlist_id, pt.position
  `).all() as UnresolvedPlaylistTrackRow[];
  if (unresolved.length === 0) return 0;

  const byProvider = new Map<string, UnresolvedPlaylistTrackRow[]>();
  for (const row of unresolved) {
    const bucket = byProvider.get(row.provider);
    if (bucket) bucket.push(row);
    else byProvider.set(row.provider, [row]);
  }

  const updates: Array<{ playlistId: number; position: number; recordingId: number }> = [];
  for (const [provider, rows] of byProvider) {
    const resolved = findRecordings(rows, provider);
    for (let index = 0; index < rows.length; index += 1) {
      const recordingId = resolved[index];
      if (recordingId !== null) {
        updates.push({
          playlistId: rows[index].playlist_id,
          position: rows[index].position,
          recordingId,
        });
      }
    }
  }
  if (updates.length === 0) return 0;

  return withSqliteWriteGate(() => db.transaction(() => {
    const update = db.prepare(`
      UPDATE PlaylistTracks
      SET recording_id = ?
      WHERE playlist_id = ? AND position = ? AND recording_id IS NULL
    `);
    let changed = 0;
    for (const match of updates) {
      changed += update.run(match.recordingId, match.playlistId, match.position).changes;
    }
    return changed;
  })(), "playlists:relink");
}

/** A followed playlist as it was read last time; another one straight from the service. */
export async function getPlaylist(key: PlaylistKey): Promise<PlaylistDetailContract> {
  const followed = findFollowed(key);
  const offered = followed ? null : await offeredPlaylist(key);
  const tracks = followed
    ? recogniseNewMusic(key.provider, db.prepare("SELECT * FROM PlaylistTracks WHERE playlist_id = ? ORDER BY position").all(followed.id) as TrackRow[])
    : await readTracks(key);
  const image = followed ? followed.image : offered!.image;
  return {
    ...key,
    title: followed?.title ?? offered!.title,
    // The page takes its colours from the cover, which a browser only allows for our own address.
    image: mediaCoverProxyUrl(image) ?? image,
    trackCount: tracks.length,
    followed: Boolean(followed),
    providerName: playlistSourceName(key.provider),
    syncedAt: followed?.synced_at ?? null,
    syncError: followed?.sync_error ?? null,
    downloadMode: followed?.download_mode ?? "off",
    tracks: describeTracks(key.provider, tracks),
  };
}

/**
 * Look up the album of a track in MusicBrainz, without following its artist.
 * False when the artist is known there and the track is not; an artist that is
 * not recognised, or a catalogue that does not answer, is an error.
 */
async function addToCatalogue(provider: string, track: TrackRow, lookedUpArtists: Set<string>): Promise<boolean> {
  const recognised = () => recogniseNewMusic(provider, [track])[0].recording_id !== null;
  if (recognised()) return true;
  let artistMbid = track.artist_provider_id;
  if (provider === OWN_PLAYLISTS.id) {
    if (!lookedUpArtists.has(artistMbid)) await servarrMetadata.syncArtist(artistMbid);
  } else {
    const artist = { providerId: track.artist_provider_id, name: track.artist_name };
    const identity = await identifyProviderArtist(playlistProvider(provider), artist);
    if (!identity.mbid) throw new Error(`${track.artist_name} was not found in MusicBrainz`);
    artistMbid = identity.mbid;
    if (!lookedUpArtists.has(artistMbid)) {
      await servarrMetadata.syncArtist(artistMbid);
      await withSqliteWriteGate(() => ProviderArtistIdentityService.store(provider, artist, identity), "playlists:artist");
    }
  }
  lookedUpArtists.add(artistMbid);
  const albums = (db.prepare(`
    SELECT mbid, title, primary_type AS primaryType, first_release_date AS firstReleaseDate FROM Albums WHERE artist_mbid = ?
  `).all(artistMbid) as MusicBrainzReleaseGroupForMatching[]);
  // The album the service names, else a single with the title of the track.
  for (const title of new Set([track.album_title, track.title])) {
    const album = matchProviderAlbumToReleaseGroup({ providerId: track.provider_track_id, title }, albums).releaseGroup;
    if (!album) continue;
    await servarrMetadata.syncReleaseGroup(album.mbid, artistMbid);
    if (recognised()) return true;
  }
  return false;
}

type AlbumOfTrack = { mbid: string; type: string | null; artistMbid: string; released: string | null };

/**
 * The album to monitor for a recording: a studio album before a single or a
 * compilation, then the one the service names, then the oldest. Null when one
 * is monitored already or when you removed one of them yourself, and "track"
 * when there are only compilations of all sorts of artists.
 */
function albumToMonitor(recordingId: number, wantedTitle: string): AlbumOfTrack | "track" | null {
  const albums = db.prepare(`
    SELECT DISTINCT album.mbid, album.title, album.primary_type AS type, album.artist_mbid AS artistMbid, album.first_release_date AS released,
      album.primary_type = 'Album' AND COALESCE(album.secondary_types, '[]') IN ('', '[]') AS studio,
      EXISTS (
        SELECT 1 FROM LibraryAlbums chosen JOIN Libraries library ON library.id = chosen.library_id AND library.enabled = 1
        WHERE chosen.release_group_id = album.id
      ) AS monitored,
      EXISTS (SELECT 1 FROM LibraryUserExclusions refused WHERE refused.release_group_id = album.id AND refused.edition_id IS NULL) AS refused
    FROM Tracks track
    JOIN AlbumEditions edition ON edition.id = track.album_edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    WHERE track.recording_id = ?
  `).all(recordingId) as Array<AlbumOfTrack & { title: string; studio: number | null; monitored: number; refused: number }>;
  if (albums.some(({ monitored, refused }) => monitored || refused)) return null;
  const named = (title: string) => Number(title.toLowerCase() === wantedTitle.toLowerCase());
  return albums.filter(({ artistMbid }) => artistMbid && artistMbid !== VARIOUS_ARTISTS_MBID).sort((left, right) => (right.studio ?? 0) - (left.studio ?? 0)
    || named(right.title) - named(left.title)
    || (left.released ?? "9999").localeCompare(right.released ?? "9999"))[0] ?? "track";
}

/** A service often lists the single of a song; the studio albums that came out around it are looked up too. */
async function lookUpAlbumOfSingle(recordingId: number, wantedTitle: string): Promise<ReturnType<typeof albumToMonitor>> {
  const chosen = albumToMonitor(recordingId, wantedTitle);
  if (chosen === "track" || chosen?.type !== "Single" || !chosen.released) return chosen;
  const nearest = (order: string) => db.prepare(`
    SELECT mbid FROM Albums
    WHERE artist_mbid = ? AND primary_type = 'Album' AND COALESCE(secondary_types, '[]') IN ('', '[]') AND first_release_date ${order} LIMIT 1
  `).pluck().get(chosen.artistMbid, chosen.released) as string | undefined;
  for (const album of [nearest(">= ? ORDER BY first_release_date"), nearest("< ? ORDER BY first_release_date DESC")]) {
    if (!album) continue;
    await servarrMetadata.syncReleaseGroup(album, chosen.artistMbid);
    const found = albumToMonitor(recordingId, wantedTitle);
    if (found === null || found === "track" || found.mbid !== chosen.mbid) return found;
  }
  return chosen;
}

/**
 * Ask for what is new on the list, each thing once, and again for what failed.
 * A track is downloaded from the best known source, else as the service of the
 * playlist has it (for our own lists the services are searched first), or its
 * album is monitored if that is what you chose. One that is not in the catalogue
 * is looked up there first, unless its artist is to be followed too: then that
 * brings the album.
 */
export async function requestNewMusic(
  playlistId: number,
  options: { isCancelled?: () => boolean; onProgress?: (progress: number, description: string) => void } = {},
): Promise<void> {
  const playlist = db.prepare("SELECT * FROM Playlists WHERE id = ?").get(playlistId) as PlaylistRow | undefined;
  if (!playlist || playlist.download_mode === "off") return;
  const isOwn = playlist.provider === OWN_PLAYLISTS.id;
  // Housekeeping reads the lists before it clears yesterday's commands, so it sees each failure once.
  // A track that did arrive and that somebody deleted is not asked for again.
  const failed = new Set(db.prepare(`
    SELECT json_extract(payload, '$.canonicalTrackMbid') FROM commands
    WHERE name IN ('DownloadTrack', 'FindTrack') AND status = 'failed' AND json_valid(payload)
  `).pluck().all());
  const all = db.prepare("SELECT * FROM PlaylistTracks WHERE playlist_id = ? ORDER BY position").all(playlist.id) as TrackRow[];
  const retry = new Set(describeTracks(playlist.provider, failed.size > 0 ? all.filter(({ requested }) => requested === "track") : [])
    .filter(({ state, trackMbid }) => state === "available" && failed.has(trackMbid)).map(({ position }) => position));
  const rows = all.filter(({ requested, position }) => requested !== "track" || retry.has(position));
  const described = describeTracks(playlist.provider, rows);
  const pause = sliceWork();
  const downloads: Array<{ track: PlaylistTrackContract; queue: () => void }> = [];
  const strangers: PlaylistTrackContract[] = [];
  const notFound: PlaylistTrackContract[] = [];
  const albums = new Map<string, PlaylistTrackContract[]>();
  const lookedUpArtists = new Set<string>();
  const refusedOnList = db.prepare(`
    SELECT 1 FROM ProviderItems
    WHERE provider = ? AND entity_type = 'track' AND provider_id = ? AND NOT ${providerItemAvailableSql("availability", "provider")}
  `);
  const followed = new Set(db.prepare(`
    SELECT artist.mbid FROM LibraryArtists member JOIN ArtistMetadata artist ON artist.id = member.artist_metadata_id
    WHERE member.library_origin IS NOT 'album'
  `).pluck().all() as string[]);
  for (let index = 0; index < rows.length; index += 1) {
    await pause();
    if (options.isCancelled?.()) return;
    options.onProgress?.(Math.floor((index / rows.length) * 100), `Looking up "${playlist.title}", track ${index + 1} of ${rows.length}`);
    const row = rows[index];
    let track = described[index];
    const isStranger = !track.artistMbid || !followed.has(track.artistMbid);
    if (playlist.download_mode === "artists" && isStranger && !row.requested && track.providerArtistId) {
      strangers.push(track);
    } else if (track.state === "unknown" && !row.requested && track.providerArtistId) {
      try {
        if (await addToCatalogue(playlist.provider, row, lookedUpArtists)) track = describeTracks(playlist.provider, [row])[0];
        else notFound.push(track);
      } catch (error) {
        console.warn(`[Playlists] "${track.title}" of "${playlist.title}" could not be looked up:`, error);
      }
    }
    // Of an artist you follow, curation left out the album of music you have.
    if (playlist.download_mode === "albums" && row.recording_id !== null && (track.state === "available" || isStranger)) {
      let album: ReturnType<typeof albumToMonitor>;
      try {
        album = await lookUpAlbumOfSingle(row.recording_id, row.album_title);
      } catch (error) {
        console.warn(`[Playlists] The album of "${track.title}" could not be looked up:`, error);
        continue;
      }
      if (album !== "track") {
        if (album) albums.set(album.mbid, [...albums.get(album.mbid) ?? [], track]);
        else notFound.push(track);
        continue;
      }
    }
    if (track.state === "available") {
      const wanted = { releaseGroupMbid: track.albumMbid!, canonicalTrackMbid: track.trackMbid, canonicalRecordingMbid: null };
      const offer = await findTrackOffer(wanted)
        ?? (isOwn || refusedOnList.get(playlist.provider, row.provider_track_id) ? null
          : { provider: playlist.provider, providerTrackId: row.provider_track_id, quality: null });
      if (!offer && !isOwn) {
        notFound.push(track);
        continue;
      }
      const download = { ...wanted, title: track.title, artist: track.artistName, albumId: track.albumMbid };
      downloads.push({
        track,
        queue: () => offer ? queueTrackDownload(offer, download) : CommandQueueManager.push(
          CommandNames.FindTrack,
          { ...wanted, download, description: `Find ${track.title}` },
          `${wanted.releaseGroupMbid}:${wanted.canonicalTrackMbid}`,
          CommandPriority.Low,
          CommandTrigger.Scheduled,
        ),
      });
    }
  }

  // What fails here is asked for again at the next refresh of the list.
  const failedIds = new Set<string>();
  const attempt = async (tracks: PlaylistTrackContract[], monitor: () => Promise<unknown>) => {
    try {
      await monitor();
    } catch (error) {
      console.warn(`[Playlists] "${tracks[0].artistName}" of "${playlist.title}" could not be monitored:`, error);
      for (const { providerTrackId } of tracks) failedIds.add(providerTrackId);
    }
  };
  const intake = { priority: CommandPriority.Normal, trigger: CommandTrigger.Scheduled };
  for (const [album, tracks] of albums) {
    await attempt(tracks, () => AlbumCommandService.setAlbumMonitored(album, true, { kind: "all-audio-libraries" }, intake));
  }
  if (isOwn) {
    for (const artistId of new Set(strangers.map(({ providerArtistId }) => providerArtistId))) {
      const tracks = strangers.filter(({ providerArtistId }) => providerArtistId === artistId);
      await attempt(tracks, () => monitorArtistAndQueueIntake({ artistId, artistName: tracks[0].artistName, ...intake }));
    }
  }
  await withSqliteWriteGate(() => db.transaction(() => {
    // Not by position: the list may have been refreshed during the lookups.
    const requested = db.prepare("UPDATE PlaylistTracks SET requested = ? WHERE playlist_id = ? AND provider_track_id = ?");
    const recognised = db.prepare("UPDATE PlaylistTracks SET recording_id = ? WHERE playlist_id = ? AND provider_track_id = ? AND recording_id IS NULL");
    for (const row of rows) if (row.recording_id !== null) recognised.run(row.recording_id, playlist.id, row.provider_track_id);
    for (const { providerTrackId } of [...strangers, ...notFound]) if (!failedIds.has(providerTrackId)) requested.run("artist", playlist.id, providerTrackId);
    for (const { providerTrackId } of [...albums.values()].flat()) if (!failedIds.has(providerTrackId)) requested.run("track", playlist.id, providerTrackId);
    for (const { track, queue } of downloads) {
      if (failedIds.has(track.providerTrackId)) continue;
      queue();
      requested.run("track", playlist.id, track.providerTrackId);
    }
    if (strangers.length === 0 || isOwn) return;
    CommandQueueManager.push(CommandNames.ImportProviderArtists, {
      providerId: playlist.provider,
      importCategory: playlist.category,
      importListId: playlist.category === "favorite-tracks" ? undefined : playlist.list_id,
      importLabel: playlist.title,
      importArtistIds: [...new Set(strangers.map(({ providerArtistId }) => providerArtistId))],
    }, undefined, CommandPriority.Normal, CommandTrigger.Scheduled);
  })(), "playlists:request");
}

/** Follow a playlist, or read one that is followed again. */
export async function followPlaylist(key: PlaylistKey, downloadMode?: PlaylistDownloadMode): Promise<void> {
  const existing = findFollowed(key);
  let title: string;
  let image: string | null;
  try {
    ({ title, image } = await offeredPlaylist(key));
  } catch (error) {
    if (!existing || (error as { status?: number })?.status !== 404) throw error;
    ({ title, image } = existing);
  }
  const tracks = await readTracks(key);
  await withSqliteWriteGate(() => db.transaction(() => {
    const id = db.prepare(`
      INSERT INTO Playlists (provider, category, list_id, title, image, download_mode, synced_at)
      VALUES (@provider, @category, @listId, @title, @image, COALESCE(@downloadMode, 'off'), CURRENT_TIMESTAMP)
      ON CONFLICT(provider, category, list_id) DO UPDATE SET
        title = excluded.title, image = excluded.image, synced_at = excluded.synced_at, sync_error = NULL,
        download_mode = COALESCE(@downloadMode, download_mode)
      RETURNING id
    `).pluck().get({ ...key, title, image, downloadMode: downloadMode ?? null });
    const requested = new Map(db.prepare("SELECT provider_track_id, requested FROM PlaylistTracks WHERE playlist_id = ?")
      .raw().all(id) as Array<[string, TrackRow["requested"]]>);
    db.prepare("DELETE FROM PlaylistTracks WHERE playlist_id = ?").run(id);
    const insert = db.prepare(`
      INSERT INTO PlaylistTracks
        (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, isrc, duration, recording_id, requested, cover)
      VALUES (${id}, @position, @provider_track_id, @title, @artist_name, @artist_provider_id, @album_title, @isrc, @duration, @recording_id, @requested, @cover)
    `);
    for (const track of tracks) insert.run({ ...track, requested: requested.get(track.provider_track_id) ?? null });
    // An album brings what a single track did not, and the other way round.
    if (downloadMode && downloadMode !== existing?.download_mode && [downloadMode, existing?.download_mode].includes("albums")) {
      db.prepare("UPDATE PlaylistTracks SET requested = NULL WHERE playlist_id = ?").run(id);
    }
    if (downloadMode === "artists" && existing?.download_mode !== "artists") {
      // Artists whose tracks were asked for by themselves are to be followed now.
      db.prepare(`
        UPDATE PlaylistTracks SET requested = NULL
        WHERE playlist_id = ? AND NOT EXISTS (
          SELECT 1 FROM Recordings recording JOIN LibraryArtists member ON member.artist_metadata_id = recording.artist_metadata_id
          WHERE recording.id = PlaylistTracks.recording_id AND member.library_origin IS NOT 'album'
        )
      `).run(id);
    }
  })(), "playlists:follow");
  await writePlaylistFile(findFollowed(key)!);
}

/** Ask for the music of a playlist somebody just followed, in the background. */
export async function queuePlaylistDownload(key: PlaylistKey): Promise<void> {
  const playlist = findFollowed(key);
  if (!playlist || playlist.download_mode === "off") return;
  await withSqliteWriteGate(() => CommandQueueManager.push(
    CommandNames.DownloadPlaylist,
    { playlistId: playlist.id, title: playlist.title },
    String(playlist.id),
    CommandPriority.Normal,
    CommandTrigger.Manual,
  ), "playlists:download");
}

export async function unfollowPlaylist(key: PlaylistKey): Promise<void> {
  const row = findFollowed(key);
  if (!row) return;
  await withSqliteWriteGate(() => db.prepare("DELETE FROM Playlists WHERE id = ?").run(row.id), "playlists:unfollow");
  if (row.file_path) fs.rmSync(row.file_path, { force: true });
}

/**
 * The tracks you have, as an .m3u8 in the stereo library for standalone players
 * (Plex and Jellyfin playlists are synced through their APIs).
 */
async function writePlaylistFile(playlist: PlaylistRow): Promise<void> {
  const library = audioLibraries().find(({ slot }) => slot === "stereo");
  if (!library || !fs.existsSync(library.rootPath)) return;
  const folder = path.join(library.rootPath, PLAYLIST_FOLDER);
  const filePath = path.join(folder, `${cleanFileName(`${playlist.title} (${playlistSourceName(playlist.provider)})`)}.m3u8`);
  const tracks = db.prepare(`
    SELECT title, artist_name, duration, recording_id
    FROM PlaylistTracks
    WHERE playlist_id = ?
    ORDER BY position
  `).all(playlist.id) as Array<{ title: string; artist_name: string; duration: number; recording_id: number | null }>;
  const bestFiles = resolveBestAudioFilesByRecording(
    tracks.map((track) => track.recording_id).filter((id): id is number => id !== null),
    { libraryId: library.libraryId },
  );
  const entries = tracks.flatMap((track) => {
    const resolved = track.recording_id !== null ? bestFiles.get(track.recording_id) : undefined;
    return resolved ? [
      `#EXTINF:${track.duration},${track.artist_name} - ${track.title}`,
      path.relative(folder, resolved.filePath).split(path.sep).join("/"),
    ] : [];
  });

  if (playlist.file_path && (playlist.file_path !== filePath || !entries.length)) fs.rmSync(playlist.file_path, { force: true });
  if (entries.length) {
    writeFileAtomic(filePath, ["#EXTM3U", `#PLAYLIST:${playlist.title}`, ...entries, ""].join("\n"));
  }
  await withSqliteWriteGate(
    () => db.prepare("UPDATE Playlists SET file_path = ? WHERE id = ?").run(entries.length ? filePath : null, playlist.id),
    "playlists:file",
  );
}

/** Read every followed playlist again. One that fails keeps its tracks and says why. */
export async function syncFollowedPlaylists(
  options?: { isCancelled?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): Promise<void> {
  for (const playlist of getFollowedPlaylists()) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    try {
      await followPlaylist(playlist);
      await requestNewMusic(findFollowed(playlist)!.id, options);
    } catch (error) {
      if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[Playlists] "${playlist.title}" could not be read:`, message);
      const row = findFollowed(playlist);
      if (!row) continue;
      await withSqliteWriteGate(() => db.prepare("UPDATE Playlists SET sync_error = ? WHERE id = ?").run(message, row.id), "playlists:error");
      await writePlaylistFile(row);
    }
  }
}
