import { db } from "../../database.js";
import {
  MEDIA_SERVER_NAMES,
  parseMediaServerComparisonReportContract,
  type MediaServer,
  type MediaServerCheckContract,
  type MediaServerComparisonContract,
  type MediaServerComparisonReportContract,
  type MediaServerPlaylistSyncContract,
} from "../../contracts/config.js";
import { CommandNames } from "../commands/command-names.js";
import { Config, getConfigSection } from "../config/config.js";
import { JellyfinClient } from "./jellyfin-client.js";
import { isInside } from "./folder-mapping.js";
import { mediaServerFolders } from "./media-server-paths.js";
import { PlexClient } from "./plex-client.js";

const LIBRARY_NAMES = { music: "Stereo", spatial: "Spatial", video: "Video" } as const;

async function loadSections(server: MediaServer): Promise<Array<{ title: string; locations: string[] }>> {
  const config = getConfigSection("media_servers")!;
  return server === "plex"
    ? new PlexClient(config.plex_url, config.plex_token).getSections()
    : new JellyfinClient(config.jellyfin_url, config.jellyfin_api_key).getLibraries();
}

/** The libraries that have a folder of their own. */
function usedFolders(server: MediaServer) {
  const enabled = new Set(db.prepare("SELECT name FROM Libraries WHERE enabled = 1").pluck().all() as string[]);
  return mediaServerFolders(server).filter(({ key }) => enabled.has(LIBRARY_NAMES[key])
    && (key !== "video" || Config.getPathConfig().video_folder_layout !== "inline_only"));
}

/** Whether the server answers, and in which of its libraries each Discogenius library is. */
export async function checkMediaServer(server: MediaServer): Promise<MediaServerCheckContract> {
  const name = MEDIA_SERVER_NAMES[server];
  let sections: Awaited<ReturnType<typeof loadSections>>;
  try {
    sections = await loadSections(server);
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : null;
    const message = error instanceof Error ? error.message : String(error);
    return { status: "error", message: `${name} could not be reached: ${cause ?? message}`, folders: [], server_folders: [] };
  }
  const folders = usedFolders(server).map(({ key, remote }) => ({
    key,
    path: remote,
    libraries: sections.filter((section) => section.locations.some((location) => isInside(remote, location))).map(({ title }) => title),
  }));
  // Music videos need no library of their own: Plex can also show them on the artist.
  const complete = folders.every(({ key, libraries }) => key === "video" || libraries.length > 0);
  return {
    status: complete ? "ok" : "warning",
    message: complete ? `Connected to ${name}.` : `Connected, but ${name} does not know every folder below.`,
    folders,
    server_folders: sections.flatMap(({ title, locations }) => locations.map((path) => ({ library: title, path }))),
  };
}

function lastMediaServerCommand(
  commandName: string,
  server: MediaServer,
  stoppedMessage: string,
  options: { includeAllRef?: boolean; includeComparisonDetails?: boolean } = {},
): MediaServerComparisonContract {
  const refClause = options.includeAllRef ? "ref_id IN (?, 'all')" : "ref_id = ?";
  const last = db.prepare(`
    SELECT status, error,
      json_extract(payload, '$.description') AS description,
      json_extract(payload, '$.repairableCount') AS repairableCount,
      json_extract(payload, '$.comparisonReport') AS comparisonReport
    FROM Commands WHERE name = ? AND ${refClause} ORDER BY id DESC LIMIT 1
  `).get(commandName, server) as {
    status: string;
    error: string | null;
    description: string | null;
    repairableCount: number | null;
    comparisonReport: string | null;
  } | undefined;
  if (!last) return { status: "never", message: "" };
  if (last.status === "queued" || last.status === "started") return { status: "running", message: last.description ?? "Waiting to start" };
  if (last.status === "completed") {
    const repairableCount = options.includeComparisonDetails
      && typeof last.repairableCount === "number"
      && Number.isFinite(last.repairableCount)
      ? last.repairableCount
      : undefined;
    let report: MediaServerComparisonReportContract | undefined;
    if (options.includeComparisonDetails && typeof last.comparisonReport === "string") {
      try {
        report = parseMediaServerComparisonReportContract(JSON.parse(last.comparisonReport));
      } catch {
        report = undefined;
      }
    }
    return {
      status: "done",
      message: last.description ?? "",
      ...(repairableCount !== undefined ? { repairableCount } : {}),
      ...(report !== undefined ? { report } : {}),
    };
  }
  return { status: "failed", message: last.error ?? stoppedMessage };
}

export function lastComparison(server: MediaServer): MediaServerComparisonContract {
  return lastMediaServerCommand(CommandNames.ReconcileMediaServers, server, "The comparison was stopped.", {
    includeComparisonDetails: true,
  });
}

export function lastPlaylistSync(server: MediaServer): MediaServerPlaylistSyncContract {
  return lastMediaServerCommand(CommandNames.SyncMediaServerPlaylists, server, "The playlist sync was stopped.", {
    includeAllRef: true,
  });
}
