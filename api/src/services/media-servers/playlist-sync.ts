import path from "node:path";
import { MEDIA_SERVER_NAMES, type MediaServer } from "../../contracts/config.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { getConfigSection } from "../config/config.js";
import { isRecycleBinPath } from "../mediafiles/recycle-bin.js";
import { loadCoverageUnitsForRecordings } from "../music/coverage-identity-repository.js";
import { streamingProviderManager } from "../providers/index.js";
import { comparablePath, isInside, toLocalFolder, toRemoteFolder, type MediaServerFolder } from "./folder-mapping.js";
import { JellyfinClient, type JellyfinPlaylist } from "./jellyfin-client.js";
import { mediaServerFolders } from "./media-server-paths.js";
import { PlexClient, type PlexPlaylist, type PlexSection } from "./plex-client.js";

export const MANAGED_PLAYLIST_MARKER_PREFIX = "Discogenius playlist: ";

export interface FollowedPlaylistForSync {
  id: number;
  provider: string;
  category: string;
  listId: string;
  title: string;
  filePaths: string[];
}

export interface PlaylistSyncReport {
  server: MediaServer;
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  skippedTracks: number;
  errors: string[];
}

export interface PlaylistSyncOptions {
  isCancelled?: () => boolean;
  onProgress?: (progress: number, description: string) => void;
  yieldToEventLoop?: () => Promise<void>;
}

function checkSyncCancelled(options?: PlaylistSyncOptions): void {
  if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
}

function createSyncProgressReporter(onProgress?: (progress: number, description: string) => void) {
  let highest = 0;
  return (progress: number, description: string) => {
    if (!onProgress) return;
    const clamped = Math.max(highest, Math.min(99, Math.round(progress)));
    highest = clamped;
    onProgress(clamped, description);
  };
}

export const playlistSyncMarker = (key: { provider: string; category: string; listId: string }): string =>
  `${MANAGED_PLAYLIST_MARKER_PREFIX}${key.provider}:${key.category}:${key.listId}`;

function playlistSourceLabel(providerId: string): string {
  if (providerId === "discogenius") return "Discogenius";
  return streamingProviderManager.getAllStreamingProviders().find((candidate) => candidate.id === providerId)?.name ?? providerId;
}

const formatPlaylistTitle = (playlist: Pick<FollowedPlaylistForSync, "title" | "provider">): string =>
  `${playlist.title} (${playlistSourceLabel(playlist.provider)})`;

const arraysEqual = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const emptyReport = (server: MediaServer): PlaylistSyncReport => ({
  server,
  created: 0,
  updated: 0,
  unchanged: 0,
  deleted: 0,
  skippedTracks: 0,
  errors: [],
});

function isServerEnabled(server: MediaServer): boolean {
  const config = getConfigSection("media_servers");
  if (!config) return false;
  return server === "plex"
    ? Boolean(config.plex_enabled && config.plex_url && config.plex_token)
    : Boolean(config.jellyfin_enabled && config.jellyfin_url && config.jellyfin_api_key);
}

interface TrackFileCandidate {
  id: number;
  recording_id: number;
  file_path: string;
  is_spatial: number;
}

function isBetterTrackFile(candidate: TrackFileCandidate, current: TrackFileCandidate | undefined): boolean {
  if (!current) return true;
  if (candidate.is_spatial !== current.is_spatial) return candidate.is_spatial < current.is_spatial;
  return candidate.id < current.id;
}

/** Batch-load every followed playlist and its ordered on-disk audio file paths (stereo preferred over spatial). */
export function loadFollowedPlaylistFiles(): FollowedPlaylistForSync[] {
  const playlists = db.prepare(`
    SELECT id, provider, category, list_id AS listId, title
    FROM Playlists
    ORDER BY title COLLATE NOCASE, id
  `).all() as Array<{ id: number; provider: string; category: string; listId: string; title: string }>;
  if (playlists.length === 0) return [];

  const trackRows = db.prepare(`
    SELECT pt.playlist_id, pt.recording_id
    FROM PlaylistTracks pt
    WHERE pt.playlist_id IN ${SQL_JSON_LIST}
      AND pt.recording_id IS NOT NULL
    ORDER BY pt.playlist_id ASC, pt.position ASC
  `).all(jsonList(Array.from(playlists, (playlist) => playlist.id))) as Array<{ playlist_id: number; recording_id: number }>;

  if (trackRows.length === 0) {
    return playlists.map((playlist) => ({ ...playlist, filePaths: [] }));
  }

  const playlistRecordingIds = [...new Set(trackRows.map((row) => row.recording_id))];
  const loadFilesForRecordings = (recordingIds: readonly number[]): TrackFileCandidate[] => {
    if (recordingIds.length === 0) return [];
    return (db.prepare(`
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
        AND file.missing_since IS NULL
    `).all(jsonList(recordingIds)) as TrackFileCandidate[])
      .filter((row) => !isRecycleBinPath(row.file_path));
  };

  const bestFileByRecording = new Map<number, TrackFileCandidate>();
  for (const row of loadFilesForRecordings(playlistRecordingIds)) {
    const current = bestFileByRecording.get(row.recording_id);
    if (isBetterTrackFile(row, current)) bestFileByRecording.set(row.recording_id, row);
  }

  const missingRecordingIds = playlistRecordingIds.filter((recordingId) => !bestFileByRecording.has(recordingId));
  if (missingRecordingIds.length > 0) {
    const missingJson = jsonList(missingRecordingIds);
    const artistIds = db.prepare(`
      SELECT DISTINCT artist_metadata_id
      FROM Recordings
      WHERE id IN ${SQL_JSON_LIST} AND artist_metadata_id IS NOT NULL
    `).pluck().all(missingJson) as number[];
    const releaseGroupIds = db.prepare(`
      SELECT DISTINCT edition.release_group_id
      FROM Tracks track
      JOIN AlbumEditions edition ON edition.id = track.album_edition_id
      WHERE track.recording_id IN ${SQL_JSON_LIST}
    `).pluck().all(missingJson) as number[];

    const candidateRecordingIds = new Set<number>();
    if (artistIds.length > 0) {
      for (const row of db.prepare(`
        SELECT DISTINCT file.recording_id
        FROM Recordings recording
        JOIN TrackFiles file ON file.recording_id = recording.id
        JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
        WHERE recording.artist_metadata_id IN ${SQL_JSON_LIST}
          AND recording.is_video = 0
          AND file.file_class = 'audio'
          AND file.missing_since IS NULL
      `).all(jsonList(artistIds)) as Array<{ recording_id: number }>) {
        candidateRecordingIds.add(row.recording_id);
      }
    }
    if (releaseGroupIds.length > 0) {
      for (const row of db.prepare(`
        SELECT DISTINCT file.recording_id
        FROM TrackFiles file
        JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
        WHERE file.release_group_id IN ${SQL_JSON_LIST}
          AND file.recording_id IS NOT NULL
          AND file.file_class = 'audio'
          AND file.missing_since IS NULL
      `).all(jsonList(releaseGroupIds)) as Array<{ recording_id: number }>) {
        candidateRecordingIds.add(row.recording_id);
      }
    }

    const extraRecordingIds = [...candidateRecordingIds].filter((recordingId) => !bestFileByRecording.has(recordingId));
    if (extraRecordingIds.length > 0) {
      const siblingFiles = new Map<number, TrackFileCandidate>();
      for (const row of loadFilesForRecordings(extraRecordingIds)) {
        const current = siblingFiles.get(row.recording_id);
        if (isBetterTrackFile(row, current)) siblingFiles.set(row.recording_id, row);
      }
      if (siblingFiles.size > 0) {
        const { unitByRecording } = loadCoverageUnitsForRecordings(
          db,
          [...missingRecordingIds, ...siblingFiles.keys()],
          { singleVersionsAreDuplicates: getConfigSection("filtering").skip_single_versions === true },
        );
        const bestFileByUnit = new Map<number, TrackFileCandidate>();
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
      }
    }
  }

  const filesByPlaylist = new Map<number, string[]>();
  for (const row of trackRows) {
    const file = bestFileByRecording.get(row.recording_id);
    if (!file) continue;
    const bucket = filesByPlaylist.get(row.playlist_id);
    if (bucket) bucket.push(file.file_path);
    else filesByPlaylist.set(row.playlist_id, [file.file_path]);
  }

  return playlists.map((playlist) => ({
    ...playlist,
    filePaths: filesByPlaylist.get(playlist.id) ?? [],
  }));
}

function indexPlaylists<T>(
  playlists: readonly T[],
  getInfo: (playlist: T) => { title: string; marker: string; eligible: boolean },
): {
  managedByMarker: Map<string, T[]>;
  unmarkedByTitle: Map<string, T[]>;
} {
  const managedByMarker = new Map<string, T[]>();
  const unmarkedByTitle = new Map<string, T[]>();
  for (const playlist of playlists) {
    const { title, marker, eligible } = getInfo(playlist);
    if (!eligible) continue;
    if (marker.startsWith(MANAGED_PLAYLIST_MARKER_PREFIX)) {
      const bucket = managedByMarker.get(marker);
      if (bucket) bucket.push(playlist);
      else managedByMarker.set(marker, [playlist]);
    } else if (marker.trim() === "") {
      const bucket = unmarkedByTitle.get(title);
      if (bucket) bucket.push(playlist);
      else unmarkedByTitle.set(title, [playlist]);
    }
  }
  return { managedByMarker, unmarkedByTitle };
}

function claimExistingPlaylist<T>(
  marker: string,
  title: string,
  state: { hasLocalFiles: boolean; hasIndexedItems: boolean },
  index: { managedByMarker: Map<string, T[]>; unmarkedByTitle: Map<string, T[]> },
): { existing: T | undefined; duplicates: T[] } {
  const marked = index.managedByMarker.get(marker) ?? [];
  if (marked.length > 0) {
    if (state.hasIndexedItems) {
      const [existing, ...duplicates] = marked;
      return { existing, duplicates };
    }
    // Keep existing server playlists untouched when local files exist but the server hasn't indexed them yet.
    if (state.hasLocalFiles) {
      return { existing: marked[0], duplicates: [] };
    }
    return { existing: undefined, duplicates: marked };
  }
  if (!state.hasIndexedItems) return { existing: undefined, duplicates: [] };
  const unmarked = index.unmarkedByTitle.get(title);
  return { existing: unmarked?.shift(), duplicates: [] };
}

async function attemptPlaylist(
  report: PlaylistSyncReport,
  label: string,
  work: () => Promise<void>,
  options?: PlaylistSyncOptions,
): Promise<void> {
  checkSyncCancelled(options);
  try {
    await work();
  } catch (error) {
    checkSyncCancelled(options);
    report.errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function matchingPlexAudioSections(sections: PlexSection[], folders: MediaServerFolder[]): PlexSection[] {
  return sections.filter((section) => section.type === "artist"
    && section.locations.some((location) => folders.some(({ remote }) => isInside(remote, location))));
}

async function scanMissingPlexFolders(
  plex: PlexClient,
  sections: PlexSection[],
  folders: MediaServerFolder[],
  missingLocalFolders: Set<string>,
  options?: PlaylistSyncOptions,
): Promise<void> {
  for (const localFolder of missingLocalFolders) {
    checkSyncCancelled(options);
    const remote = toRemoteFolder(localFolder, folders);
    if (!remote) continue;
    for (const section of sections) {
      if (!section.locations.some((location) => isInside(remote, location))) continue;
      checkSyncCancelled(options);
      await plex.scanFolder(section.key, remote).catch((error) => {
        console.warn(`[MediaServers] Plex could not scan ${remote}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
}

async function syncPlexPlaylists(
  playlists: FollowedPlaylistForSync[],
  options?: PlaylistSyncOptions,
): Promise<PlaylistSyncReport> {
  const report = emptyReport("plex");
  const reportProgress = createSyncProgressReporter(options?.onProgress);
  checkSyncCancelled(options);
  reportProgress(5, "Loading Plex libraries");

  const config = getConfigSection("media_servers")!;
  const plex = new PlexClient(config.plex_url, config.plex_token);
  const folders = mediaServerFolders("plex", { enabledOnly: true });
  const sections = matchingPlexAudioSections(await plex.getSections(), folders);
  checkSyncCancelled(options);
  if (sections.length === 0) {
    report.errors.push("No Plex music library matches the configured folders.");
    return report;
  }

  const trackByLocalPath = new Map<string, string>();
  let tracksSeen = 0;
  for (let sectionIdx = 0; sectionIdx < sections.length; sectionIdx++) {
    const section = sections[sectionIdx];
    const sectionBase = 10 + (40 * sectionIdx) / sections.length;
    const sectionSpan = 40 / sections.length;
    reportProgress(sectionBase, `Indexing Plex tracks in ${section.title}`);
    for await (const track of plex.tracks(section.key)) {
      checkSyncCancelled(options);
      tracksSeen += 1;
      if (track.ratingKey) {
        for (const file of track.files) {
          const local = toLocalFolder(file, folders);
          if (!local || isRecycleBinPath(local)) continue;
          trackByLocalPath.set(comparablePath(local), track.ratingKey);
        }
      }
      if (tracksSeen % 1_000 === 0) {
        reportProgress(
          sectionBase + sectionSpan * Math.min(0.95, tracksSeen / (tracksSeen + 5_000)),
          `Indexing Plex tracks in ${section.title} (${tracksSeen.toLocaleString()} scanned)`,
        );
        if (options?.yieldToEventLoop) await options.yieldToEventLoop();
      }
    }
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
  }
  reportProgress(50, `Indexed ${tracksSeen.toLocaleString()} Plex tracks`);

  checkSyncCancelled(options);
  const [machineId, existingPlaylists] = await Promise.all([
    plex.getMachineIdentifier(),
    plex.listPlaylists(),
  ]);
  checkSyncCancelled(options);
  const indexed = indexPlaylists<PlexPlaylist>(existingPlaylists, (playlist) => ({
    title: playlist.title,
    marker: playlist.summary,
    eligible: !playlist.smart,
  }));

  const seenMarkers = new Set<string>();
  const missingFolders = new Set<string>();

  for (let index = 0; index < playlists.length; index++) {
    checkSyncCancelled(options);
    const playlist = playlists[index];
    const marker = playlistSyncMarker(playlist);
    seenMarkers.add(marker);
    const title = formatPlaylistTitle(playlist);
    reportProgress(
      55 + 35 * ((index + 1) / Math.max(1, playlists.length)),
      `Syncing Plex playlist ${index + 1}/${playlists.length}: ${playlist.title}`,
    );
    const ratingKeys: string[] = [];
    for (const filePath of playlist.filePaths) {
      const ratingKey = trackByLocalPath.get(comparablePath(filePath));
      if (ratingKey) ratingKeys.push(ratingKey);
      else {
        report.skippedTracks += 1;
        missingFolders.add(path.dirname(filePath));
      }
    }
    const { existing, duplicates } = claimExistingPlaylist(
      marker,
      title,
      { hasLocalFiles: playlist.filePaths.length > 0, hasIndexedItems: ratingKeys.length > 0 },
      indexed,
    );
    for (const duplicate of duplicates) {
      await attemptPlaylist(report, duplicate.title, async () => {
        await plex.deletePlaylist(duplicate.ratingKey);
        report.deleted += 1;
      }, options);
    }
    await attemptPlaylist(report, title, async () => {
      if (ratingKeys.length === 0) {
        if (existing) report.unchanged += 1;
        return;
      }
      if (!existing) {
        const createdKey = await plex.createPlaylist(title, machineId, ratingKeys);
        await plex.updatePlaylistMetadata(createdKey, { summary: marker });
        report.created += 1;
        return;
      }
      const currentItems = await plex.getPlaylistItems(existing.ratingKey);
      const itemsMatch = arraysEqual(currentItems, ratingKeys);
      const titleMatch = existing.title === title;
      const summaryMatch = existing.summary === marker;
      if (itemsMatch && titleMatch && summaryMatch) {
        report.unchanged += 1;
        return;
      }
      if (!itemsMatch) await plex.replacePlaylistItems(existing.ratingKey, machineId, ratingKeys);
      if (!titleMatch || !summaryMatch) {
        await plex.updatePlaylistMetadata(existing.ratingKey, {
          ...(titleMatch ? {} : { title }),
          ...(summaryMatch ? {} : { summary: marker }),
        });
      }
      report.updated += 1;
    }, options);
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
  }

  for (const [marker, staleList] of indexed.managedByMarker) {
    if (seenMarkers.has(marker)) continue;
    for (const stale of staleList) {
      await attemptPlaylist(report, stale.title, async () => {
        await plex.deletePlaylist(stale.ratingKey);
        report.deleted += 1;
      }, options);
    }
  }

  if (missingFolders.size > 0) {
    reportProgress(95, `Requesting Plex scan for ${missingFolders.size} unindexed folder(s)`);
    await scanMissingPlexFolders(plex, sections, folders, missingFolders, options);
  }
  return report;
}

async function resolveJellyfinUserId(jellyfin: JellyfinClient): Promise<string | undefined> {
  try {
    const users = await jellyfin.listUsers();
    const active = users.filter((user) => !user.isDisabled);
    return (active.find((user) => user.isAdmin) ?? active[0])?.id;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("HTTP 403")) return undefined;
    throw error;
  }
}

async function syncJellyfinPlaylists(
  playlists: FollowedPlaylistForSync[],
  options?: PlaylistSyncOptions,
): Promise<PlaylistSyncReport> {
  const report = emptyReport("jellyfin");
  const reportProgress = createSyncProgressReporter(options?.onProgress);
  checkSyncCancelled(options);
  reportProgress(10, "Loading Jellyfin audio items and playlists");

  const config = getConfigSection("media_servers")!;
  const jellyfin = new JellyfinClient(config.jellyfin_url, config.jellyfin_api_key);
  const folders = mediaServerFolders("jellyfin", { enabledOnly: true });
  const [userId, audioItems, existingPlaylists] = await Promise.all([
    resolveJellyfinUserId(jellyfin),
    jellyfin.listAudioItems({ isCancelled: options?.isCancelled }),
    jellyfin.listPlaylists(),
  ]);
  checkSyncCancelled(options);

  const itemByLocalPath = new Map<string, string>();
  for (let i = 0; i < audioItems.length; i++) {
    const item = audioItems[i];
    const local = toLocalFolder(item.path, folders);
    if (local && !isRecycleBinPath(local)) {
      itemByLocalPath.set(comparablePath(local), item.id);
    }
    if ((i + 1) % 5_000 === 0) {
      checkSyncCancelled(options);
      if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    }
  }
  reportProgress(50, `Indexed ${itemByLocalPath.size.toLocaleString()} Jellyfin tracks`);

  const indexed = indexPlaylists<JellyfinPlaylist>(existingPlaylists, (playlist) => ({
    title: playlist.name,
    marker: playlist.overview,
    eligible: true,
  }));

  const seenMarkers = new Set<string>();
  const missingFolders = new Set<string>();

  for (let index = 0; index < playlists.length; index++) {
    checkSyncCancelled(options);
    const playlist = playlists[index];
    const marker = playlistSyncMarker(playlist);
    seenMarkers.add(marker);
    const title = formatPlaylistTitle(playlist);
    reportProgress(
      55 + 35 * ((index + 1) / Math.max(1, playlists.length)),
      `Syncing Jellyfin playlist ${index + 1}/${playlists.length}: ${playlist.title}`,
    );
    const itemIds: string[] = [];
    for (const filePath of playlist.filePaths) {
      const itemId = itemByLocalPath.get(comparablePath(filePath));
      if (itemId) itemIds.push(itemId);
      else {
        report.skippedTracks += 1;
        missingFolders.add(path.dirname(filePath));
      }
    }
    const { existing, duplicates } = claimExistingPlaylist(
      marker,
      title,
      { hasLocalFiles: playlist.filePaths.length > 0, hasIndexedItems: itemIds.length > 0 },
      indexed,
    );
    for (const duplicate of duplicates) {
      await attemptPlaylist(report, duplicate.name, async () => {
        await jellyfin.deleteItem(duplicate.id);
        report.deleted += 1;
      }, options);
    }
    await attemptPlaylist(report, title, async () => {
      if (itemIds.length === 0) {
        if (existing) report.unchanged += 1;
        return;
      }
      if (!existing) {
        const createdId = await jellyfin.createPlaylist(title, itemIds, userId);
        await jellyfin.updateItemMetadata(createdId, { Overview: marker }, userId);
        report.created += 1;
        return;
      }
      const currentItems = await jellyfin.getPlaylistItems(existing.id, userId);
      const itemsMatch = arraysEqual(currentItems.map((item) => item.id), itemIds);
      const titleMatch = existing.name === title;
      const overviewMatch = existing.overview === marker;
      if (itemsMatch && titleMatch && overviewMatch) {
        report.unchanged += 1;
        return;
      }
      if (!itemsMatch) {
        if (currentItems.length > 0) {
          await jellyfin.removePlaylistItems(existing.id, currentItems.map((item) => item.entryId));
        }
        await jellyfin.addPlaylistItems(existing.id, itemIds, userId);
      }
      if (!titleMatch || !overviewMatch) {
        await jellyfin.updateItemMetadata(existing.id, {
          ...(titleMatch ? {} : { Name: title }),
          ...(overviewMatch ? {} : { Overview: marker }),
        }, userId);
      }
      report.updated += 1;
    }, options);
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
  }

  for (const [marker, staleList] of indexed.managedByMarker) {
    if (seenMarkers.has(marker)) continue;
    for (const stale of staleList) {
      await attemptPlaylist(report, stale.name, async () => {
        await jellyfin.deleteItem(stale.id);
        report.deleted += 1;
      }, options);
    }
  }

  const remoteMissing = Array.from(missingFolders)
    .map((folder) => toRemoteFolder(folder, folders))
    .filter((folder): folder is string => Boolean(folder));
  if (remoteMissing.length > 0) {
    checkSyncCancelled(options);
    reportProgress(95, `Notifying Jellyfin about ${remoteMissing.length} unindexed folder(s)`);
    await jellyfin.notifyFoldersChanged(remoteMissing).catch((error) => {
      console.warn(`[MediaServers] Jellyfin could not be told about playlist folders: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return report;
}

export async function syncPlaylistsToMediaServer(
  server: MediaServer,
  playlists: FollowedPlaylistForSync[] = loadFollowedPlaylistFiles(),
  options?: PlaylistSyncOptions,
): Promise<PlaylistSyncReport> {
  return server === "plex" ? syncPlexPlaylists(playlists, options) : syncJellyfinPlaylists(playlists, options);
}

export async function syncMediaServerPlaylists(
  server?: MediaServer,
  options?: PlaylistSyncOptions,
): Promise<PlaylistSyncReport[]> {
  const targets: MediaServer[] = server ? [server] : ["plex", "jellyfin"];
  const enabled = targets.filter(isServerEnabled);
  if (enabled.length === 0) return [];
  const reportProgress = createSyncProgressReporter(options?.onProgress);
  checkSyncCancelled(options);
  reportProgress(5, "Loading followed playlists");
  const playlists = loadFollowedPlaylistFiles();
  const reports: PlaylistSyncReport[] = [];
  for (let i = 0; i < enabled.length; i++) {
    const target = enabled[i];
    checkSyncCancelled(options);
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    const serverBase = 10 + (85 * i) / enabled.length;
    const serverSpan = 85 / enabled.length;
    try {
      reports.push(await syncPlaylistsToMediaServer(target, playlists, {
        isCancelled: options?.isCancelled,
        yieldToEventLoop: options?.yieldToEventLoop,
        onProgress: (pct, description) => reportProgress(serverBase + (serverSpan * pct) / 100, description),
      }));
    } catch (error) {
      checkSyncCancelled(options);
      const report = emptyReport(target);
      report.errors.push(error instanceof Error ? error.message : String(error));
      reports.push(report);
    }
  }
  return reports;
}

export async function queueMediaServerPlaylistSync(server?: MediaServer): Promise<void> {
  const targets: MediaServer[] = server ? [server] : ["plex", "jellyfin"];
  if (!targets.some(isServerEnabled)) return;
  await withSqliteWriteGate(() => CommandQueueManager.push(
    CommandNames.SyncMediaServerPlaylists,
    server ? { server } : {},
    server ?? "all",
    CommandPriority.Normal,
    CommandTrigger.Manual,
  ), "playlists:media-server-sync");
}

export function describePlaylistSyncReport(reports: PlaylistSyncReport[]): string {
  if (reports.length === 0) return "No enabled media servers to sync playlists to.";
  return reports.map((report) => {
    const parts = [
      `${report.created} created`,
      `${report.updated} updated`,
      `${report.deleted} deleted`,
      `${report.unchanged} unchanged`,
    ];
    if (report.skippedTracks > 0) parts.push(`${report.skippedTracks} unindexed track(s) skipped`);
    if (report.errors.length > 0) parts.push(`${report.errors.length} error(s): ${report.errors[0]}`);
    return `${MEDIA_SERVER_NAMES[report.server]}: ${parts.join(", ")}`;
  }).join("; ");
}
