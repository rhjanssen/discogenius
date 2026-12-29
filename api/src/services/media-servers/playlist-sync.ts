import path from "node:path";
import { MEDIA_SERVER_NAMES, type MediaServer } from "../../contracts/config.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { getConfigSection } from "../config/config.js";
import { isRecycleBinPath } from "../mediafiles/recycle-bin.js";
import { relinkUnresolvedPlaylistTracks, resolveBestAudioFilesByRecording } from "../music/playlist-service.js";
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

/**
 * The markers this installation has put on a server. Another Discogenius on the
 * same server marks its playlists the same way, and those are not ours to delete.
 */
const managedPlaylistsKey = (server: MediaServer): string => `media_servers.managed_playlists.${server}`;

function readManagedMarkers(server: MediaServer): Set<string> {
  const value = db.prepare("SELECT value FROM config WHERE key = ?").pluck().get(managedPlaylistsKey(server)) as string | undefined;
  return new Set(value ? JSON.parse(value) as string[] : []);
}

async function writeManagedMarkers(server: MediaServer, markers: Iterable<string>): Promise<void> {
  const value = JSON.stringify([...new Set(markers)].sort());
  await withSqliteWriteGate(() => db.prepare(`
    INSERT INTO config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value
  `).run(managedPlaylistsKey(server), value), "playlists:managed-markers");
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

  const bestFileByRecording = resolveBestAudioFilesByRecording(trackRows.map((row) => row.recording_id));

  const filesByPlaylist = new Map<number, string[]>();
  for (const row of trackRows) {
    const file = bestFileByRecording.get(row.recording_id);
    if (!file) continue;
    const bucket = filesByPlaylist.get(row.playlist_id);
    if (bucket) bucket.push(file.filePath);
    else filesByPlaylist.set(row.playlist_id, [file.filePath]);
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

async function claimExistingPlaylist<T>(
  marker: string,
  title: string,
  state: { hasLocalFiles: boolean; wantedItems: readonly string[] },
  index: { managedByMarker: Map<string, T[]>; unmarkedByTitle: Map<string, T[]> },
  itemsOf: (playlist: T) => Promise<string[]>,
): Promise<{ existing: T | undefined; duplicates: T[] }> {
  const hasIndexedItems = state.wantedItems.length > 0;
  const marked = index.managedByMarker.get(marker) ?? [];
  if (marked.length > 0) {
    if (hasIndexedItems) {
      const [existing, ...duplicates] = marked;
      return { existing, duplicates };
    }
    // Keep existing server playlists untouched when local files exist but the server hasn't indexed them yet.
    if (state.hasLocalFiles) {
      return { existing: marked[0], duplicates: [] };
    }
    return { existing: undefined, duplicates: marked };
  }
  // One whose marker could not be written after it was made holds exactly these
  // tracks. Any other list of that name is somebody's own.
  const unmarked = hasIndexedItems ? index.unmarkedByTitle.get(title) ?? [] : [];
  for (const candidate of unmarked) {
    if (!arraysEqual(await itemsOf(candidate), state.wantedItems)) continue;
    index.unmarkedByTitle.set(title, unmarked.filter((other) => other !== candidate));
    return { existing: candidate, duplicates: [] };
  }
  return { existing: undefined, duplicates: [] };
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

  const followedMarkers = new Set(playlists.map(playlistSyncMarker));
  const managedMarkers = readManagedMarkers("plex");
  await writeManagedMarkers("plex", [...managedMarkers, ...followedMarkers]);
  const missingFolders = new Set<string>();

  for (let index = 0; index < playlists.length; index++) {
    checkSyncCancelled(options);
    const playlist = playlists[index];
    const marker = playlistSyncMarker(playlist);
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
    let claim: Awaited<ReturnType<typeof claimExistingPlaylist<PlexPlaylist>>> | undefined;
    await attemptPlaylist(report, title, async () => {
      claim = await claimExistingPlaylist(
        marker,
        title,
        { hasLocalFiles: playlist.filePaths.length > 0, wantedItems: ratingKeys },
        indexed,
        (candidate) => plex.getPlaylistItems(candidate.ratingKey),
      );
    }, options);
    if (!claim) continue;
    const { existing, duplicates } = claim;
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

  const stillThere: string[] = [];
  for (const [marker, staleList] of indexed.managedByMarker) {
    if (followedMarkers.has(marker) || !managedMarkers.has(marker)) continue;
    for (const stale of staleList) {
      const errorsBefore = report.errors.length;
      await attemptPlaylist(report, stale.title, async () => {
        await plex.deletePlaylist(stale.ratingKey);
        report.deleted += 1;
      }, options);
      if (report.errors.length > errorsBefore) stillThere.push(marker);
    }
  }
  await writeManagedMarkers("plex", [...followedMarkers, ...stillThere]);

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

  const followedMarkers = new Set(playlists.map(playlistSyncMarker));
  const managedMarkers = readManagedMarkers("jellyfin");
  await writeManagedMarkers("jellyfin", [...managedMarkers, ...followedMarkers]);
  const missingFolders = new Set<string>();

  for (let index = 0; index < playlists.length; index++) {
    checkSyncCancelled(options);
    const playlist = playlists[index];
    const marker = playlistSyncMarker(playlist);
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
    let claim: Awaited<ReturnType<typeof claimExistingPlaylist<JellyfinPlaylist>>> | undefined;
    await attemptPlaylist(report, title, async () => {
      claim = await claimExistingPlaylist(
        marker,
        title,
        { hasLocalFiles: playlist.filePaths.length > 0, wantedItems: itemIds },
        indexed,
        async (candidate) => (await jellyfin.getPlaylistItems(candidate.id, userId)).map((item) => item.id),
      );
    }, options);
    if (!claim) continue;
    const { existing, duplicates } = claim;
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

  const stillThere: string[] = [];
  for (const [marker, staleList] of indexed.managedByMarker) {
    if (followedMarkers.has(marker) || !managedMarkers.has(marker)) continue;
    for (const stale of staleList) {
      const errorsBefore = report.errors.length;
      await attemptPlaylist(report, stale.name, async () => {
        await jellyfin.deleteItem(stale.id);
        report.deleted += 1;
      }, options);
      if (report.errors.length > errorsBefore) stillThere.push(marker);
    }
  }
  await writeManagedMarkers("jellyfin", [...followedMarkers, ...stillThere]);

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
  await relinkUnresolvedPlaylistTracks();
  checkSyncCancelled(options);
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
