import path from "node:path";
import { MEDIA_SERVER_NAMES, type MediaServer } from "../../contracts/config.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { getConfigSection } from "../config/config.js";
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

/** Batch-load every followed playlist and its ordered on-disk audio file paths (stereo preferred over spatial). */
export function loadFollowedPlaylistFiles(): FollowedPlaylistForSync[] {
  const playlists = db.prepare(`
    SELECT id, provider, category, list_id AS listId, title
    FROM Playlists
    ORDER BY title COLLATE NOCASE, id
  `).all() as Array<{ id: number; provider: string; category: string; listId: string; title: string }>;
  if (playlists.length === 0) return [];

  const fileRows = db.prepare(`
    SELECT
      pt.playlist_id,
      (
        SELECT file.file_path
        FROM TrackFiles file
        JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
        LEFT JOIN quality_profiles profile ON profile.id = library.quality_profile_id
        WHERE file.recording_id = pt.recording_id
          AND file.file_class = 'audio'
          AND file.missing_since IS NULL
        ORDER BY
          CASE WHEN EXISTS (
            SELECT 1 FROM json_each(COALESCE(profile.allowed_source_formats, '[]')) allowed
            WHERE allowed.value = 'spatial'
          ) THEN 1 ELSE 0 END,
          file.id ASC
        LIMIT 1
      ) AS file_path
    FROM PlaylistTracks pt
    WHERE pt.playlist_id IN ${SQL_JSON_LIST}
      AND pt.recording_id IS NOT NULL
    ORDER BY pt.playlist_id ASC, pt.position ASC
  `).all(jsonList(Array.from(playlists, (playlist) => playlist.id))) as Array<{ playlist_id: number; file_path: string | null }>;

  const filesByPlaylist = new Map<number, string[]>();
  for (const row of fileRows) {
    if (!row.file_path) continue;
    const bucket = filesByPlaylist.get(row.playlist_id);
    if (bucket) bucket.push(row.file_path);
    else filesByPlaylist.set(row.playlist_id, [row.file_path]);
  }

  return playlists.map((playlist) => ({
    ...playlist,
    filePaths: filesByPlaylist.get(playlist.id) ?? [],
  }));
}

async function attemptPlaylist(report: PlaylistSyncReport, label: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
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
): Promise<void> {
  for (const localFolder of missingLocalFolders) {
    const remote = toRemoteFolder(localFolder, folders);
    if (!remote) continue;
    for (const section of sections) {
      if (!section.locations.some((location) => isInside(remote, location))) continue;
      await plex.scanFolder(section.key, remote).catch((error) => {
        console.warn(`[MediaServers] Plex could not scan ${remote}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
}

async function syncPlexPlaylists(playlists: FollowedPlaylistForSync[]): Promise<PlaylistSyncReport> {
  const report = emptyReport("plex");
  const config = getConfigSection("media_servers")!;
  const plex = new PlexClient(config.plex_url, config.plex_token);
  const folders = mediaServerFolders("plex");
  const sections = matchingPlexAudioSections(await plex.getSections(), folders);
  if (sections.length === 0) {
    report.errors.push("No Plex music library matches the configured folders.");
    return report;
  }

  const trackByLocalPath = new Map<string, string>();
  for (const section of sections) {
    for await (const track of plex.tracks(section.key)) {
      if (!track.ratingKey) continue;
      for (const file of track.files) {
        trackByLocalPath.set(comparablePath(toLocalFolder(file, folders) ?? file), track.ratingKey);
      }
    }
  }

  const [machineId, existingPlaylists] = await Promise.all([
    plex.getMachineIdentifier(),
    plex.listPlaylists(),
  ]);
  const managedByMarker = new Map<string, PlexPlaylist>();
  for (const playlist of existingPlaylists) {
    if (!playlist.smart && playlist.summary.startsWith(MANAGED_PLAYLIST_MARKER_PREFIX)) {
      managedByMarker.set(playlist.summary, playlist);
    }
  }

  const seenMarkers = new Set<string>();
  const missingFolders = new Set<string>();

  for (const playlist of playlists) {
    const marker = playlistSyncMarker(playlist);
    seenMarkers.add(marker);
    const title = formatPlaylistTitle(playlist);
    const ratingKeys: string[] = [];
    for (const filePath of playlist.filePaths) {
      const ratingKey = trackByLocalPath.get(comparablePath(filePath));
      if (ratingKey) ratingKeys.push(ratingKey);
      else {
        report.skippedTracks += 1;
        missingFolders.add(path.dirname(filePath));
      }
    }
    const existing = managedByMarker.get(marker);
    await attemptPlaylist(report, title, async () => {
      if (ratingKeys.length === 0) {
        if (existing) {
          await plex.deletePlaylist(existing.ratingKey);
          report.deleted += 1;
        }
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
    });
  }

  for (const [marker, stale] of managedByMarker) {
    if (seenMarkers.has(marker)) continue;
    await attemptPlaylist(report, stale.title, async () => {
      await plex.deletePlaylist(stale.ratingKey);
      report.deleted += 1;
    });
  }

  if (missingFolders.size > 0) await scanMissingPlexFolders(plex, sections, folders, missingFolders);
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

async function syncJellyfinPlaylists(playlists: FollowedPlaylistForSync[]): Promise<PlaylistSyncReport> {
  const report = emptyReport("jellyfin");
  const config = getConfigSection("media_servers")!;
  const jellyfin = new JellyfinClient(config.jellyfin_url, config.jellyfin_api_key);
  const folders = mediaServerFolders("jellyfin");
  const [userId, audioItems, existingPlaylists] = await Promise.all([
    resolveJellyfinUserId(jellyfin),
    jellyfin.listAudioItems(),
    jellyfin.listPlaylists(),
  ]);

  const itemByLocalPath = new Map<string, string>();
  for (const item of audioItems) {
    itemByLocalPath.set(comparablePath(toLocalFolder(item.path, folders) ?? item.path), item.id);
  }

  const managedByMarker = new Map<string, JellyfinPlaylist>();
  for (const playlist of existingPlaylists) {
    if (playlist.overview.startsWith(MANAGED_PLAYLIST_MARKER_PREFIX)) {
      managedByMarker.set(playlist.overview, playlist);
    }
  }

  const seenMarkers = new Set<string>();
  const missingFolders = new Set<string>();

  for (const playlist of playlists) {
    const marker = playlistSyncMarker(playlist);
    seenMarkers.add(marker);
    const title = formatPlaylistTitle(playlist);
    const itemIds: string[] = [];
    for (const filePath of playlist.filePaths) {
      const itemId = itemByLocalPath.get(comparablePath(filePath));
      if (itemId) itemIds.push(itemId);
      else {
        report.skippedTracks += 1;
        missingFolders.add(path.dirname(filePath));
      }
    }
    const existing = managedByMarker.get(marker);
    await attemptPlaylist(report, title, async () => {
      if (itemIds.length === 0) {
        if (existing) {
          await jellyfin.deleteItem(existing.id);
          report.deleted += 1;
        }
        return;
      }
      if (!existing) {
        const createdId = await jellyfin.createPlaylist(title, itemIds, userId);
        await jellyfin.setItemOverview(createdId, marker, userId);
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
      if (!titleMatch) await jellyfin.updatePlaylist(existing.id, { Name: title });
      if (!overviewMatch) await jellyfin.setItemOverview(existing.id, marker, userId);
      report.updated += 1;
    });
  }

  for (const [marker, stale] of managedByMarker) {
    if (seenMarkers.has(marker)) continue;
    await attemptPlaylist(report, stale.name, async () => {
      await jellyfin.deleteItem(stale.id);
      report.deleted += 1;
    });
  }

  const remoteMissing = Array.from(missingFolders)
    .map((folder) => toRemoteFolder(folder, folders))
    .filter((folder): folder is string => Boolean(folder));
  if (remoteMissing.length > 0) {
    await jellyfin.notifyFoldersChanged(remoteMissing).catch((error) => {
      console.warn(`[MediaServers] Jellyfin could not be told about playlist folders: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return report;
}

export async function syncPlaylistsToMediaServer(
  server: MediaServer,
  playlists: FollowedPlaylistForSync[] = loadFollowedPlaylistFiles(),
): Promise<PlaylistSyncReport> {
  return server === "plex" ? syncPlexPlaylists(playlists) : syncJellyfinPlaylists(playlists);
}

export async function syncMediaServerPlaylists(
  server?: MediaServer,
  options?: { isCancelled?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): Promise<PlaylistSyncReport[]> {
  const targets: MediaServer[] = server ? [server] : ["plex", "jellyfin"];
  const enabled = targets.filter(isServerEnabled);
  if (enabled.length === 0) return [];
  const playlists = loadFollowedPlaylistFiles();
  const reports: PlaylistSyncReport[] = [];
  for (const target of enabled) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    try {
      reports.push(await syncPlaylistsToMediaServer(target, playlists));
    } catch (error) {
      if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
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
