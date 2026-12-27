import path from "node:path";
import type { MediaServer } from "../../contracts/config.js";
import { getConfigSection } from "../config/config.js";
import { runRead } from "../database/read-workers.js";
import { isRecycleBinPath } from "../mediafiles/recycle-bin.js";
import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";
import { comparablePath, isInside, toLocalFolder } from "./folder-mapping.js";
import { JellyfinClient } from "./jellyfin-client.js";
import type { IdentifiedFile } from "./identified-files.js";
import { mediaServerFolders } from "./media-server-paths.js";
import { extractMusicBrainzIdFromPlexGuids, isLocalPlexGuid, PlexClient, type PlexLibraryItem } from "./plex-client.js";

type Kind = "artist" | "album";

export interface ServerMatchReport {
  /** Albums of the server that hold files of Discogenius. */
  albums: number;
  /** One artist or edition shown as several. */
  split: Array<{ kind: Kind; title: string }>;
  /** Shown without a MusicBrainz ID, or with that of something else. */
  misidentified: Array<{ kind: Kind; title: string }>;
  /** Files of several editions shown as one album. No server can be told how to take those apart. */
  mixed: string[];
  fixed: number;
  errors: string[];
}

const emptyReport = (): ServerMatchReport => ({ albums: 0, split: [], misidentified: [], mixed: [], fixed: 0, errors: [] });

/** One failing item must not keep the rest from being repaired. */
async function attempt(report: ServerMatchReport, work: () => Promise<void>): Promise<void> {
  try {
    await work();
    report.fixed += 1;
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error));
  }
}

interface Shown { tracks: number; files: Map<string, IdentifiedFile> }

function note(shown: Map<string, Shown>, key: string, identity: string, file: IdentifiedFile): void {
  const entry = shown.get(key) ?? { tracks: 0, files: new Map() };
  entry.tracks += 1;
  entry.files.set(identity, file);
  shown.set(key, entry);
}

async function comparePlex(fix: boolean): Promise<ServerMatchReport> {
  const config = getConfigSection("media_servers")!;
  const plex = new PlexClient(config.plex_url, config.plex_token);
  const folders = mediaServerFolders("plex", { enabledOnly: true });
  const files = new Map(
    (await runRead("identifiedFiles"))
      .filter((file) => !isRecycleBinPath(file.file_path))
      .map((file) => [comparablePath(file.file_path), file]),
  );
  const report = emptyReport();
  const sections = (await plex.getSections()).filter((section) => section.type === "artist"
    && section.locations.some((location) => folders.some(({ remote }) => isInside(remote, location))));

  for (const section of sections) {
    const albums = new Map<string, Shown>();
    const artists = new Map<string, Shown>();
    for await (const track of plex.tracks(section.key)) {
      const file = track.files
        .map((name) => toLocalFolder(name, folders))
        .filter((local): local is string => local !== null && !isRecycleBinPath(local))
        .map((local) => files.get(comparablePath(local)))
        .find(Boolean);
      if (!file) continue;
      note(albums, track.albumKey, `${file.library}:${file.edition}`, file);
      if (file.artist !== VARIOUS_ARTISTS_MBID) note(artists, track.artistKey, file.artist, file);
    }
    report.albums += albums.size;

    const check = async (kind: Kind, shown: Map<string, Shown>, items: PlexLibraryItem[]) => {
      const byKey = new Map(items.map((item) => [item.ratingKey, item]));
      const byIdentity = new Map<string, Array<{ item: PlexLibraryItem; tracks: number; file: IdentifiedFile }>>();
      for (const [key, entry] of shown) {
        const item = byKey.get(key);
        if (!item) continue;
        if (entry.files.size > 1) {
          if (kind === "album") report.mixed.push(item.title);
          continue;
        }
        const [[identity, file]] = entry.files;
        byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), { item, tracks: entry.tracks, file }]);
      }
      for (const group of byIdentity.values()) {
        const [{ item, file }, ...others] = group.sort((left, right) => right.tracks - left.tracks);
        if (others.length > 0) {
          report.split.push({ kind, title: item.title });
          if (fix) {
            await attempt(report, () => plex.mergeItems(section.key, item.ratingKey, others.map((other) => other.item.ratingKey)));
          }
        }
        const wanted = kind === "album" ? file.edition : file.artist;
        const found = extractMusicBrainzIdFromPlexGuids(item.guid, item.guids);
        // Which edition of the album Plex took does not change what it shows.
        const right = found
          ? found === wanted || (kind === "album" && await runRead("isEditionOf", found, file.release_group))
          : !isLocalPlexGuid(item.guid);
        if (right) continue;
        report.misidentified.push({ kind, title: item.title });
        if (fix) {
          await attempt(report, async () => {
            await plex.fixMatch(item.ratingKey, wanted, item.title);
            await plex.refreshItem(item.ratingKey);
          });
        }
      }
    };
    await check("artist", artists, await plex.listArtists(section.key));
    await check("album", albums, await plex.listAlbums(section.key));
  }
  return report;
}

/** Jellyfin makes one album of one folder, so only the identity can be wrong; the files' own tags have the right one. */
async function compareJellyfin(fix: boolean): Promise<ServerMatchReport> {
  const config = getConfigSection("media_servers")!;
  const jellyfin = new JellyfinClient(config.jellyfin_url, config.jellyfin_api_key);
  const folders = mediaServerFolders("jellyfin", { enabledOnly: true });
  const enabledRoots = folders.map((folder) => folder.local);
  const byFolder = new Map<string, Map<string, IdentifiedFile>>();
  const byAncestor = new Map<string, Map<string, IdentifiedFile>>();
  const record = (map: Map<string, Map<string, IdentifiedFile>>, folder: string, file: IdentifiedFile) => {
    const key = comparablePath(folder);
    const group = map.get(key) ?? new Map<string, IdentifiedFile>();
    if (!group.has(file.edition)) group.set(file.edition, file);
    map.set(key, group);
  };
  for (const file of await runRead("identifiedFiles")) {
    if (isRecycleBinPath(file.file_path)) continue;
    const dir = path.dirname(file.file_path);
    record(byFolder, dir, file);
    let parent = path.dirname(dir);
    for (let depth = 0; depth < 3 && parent && parent !== dir; depth++) {
      if (enabledRoots.some((root) => isInside(root, parent))) break;
      record(byAncestor, parent, file);
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  const report = emptyReport();
  for (const album of await jellyfin.listAlbums()) {
    const localPath = album.path ? toLocalFolder(album.path, folders) : null;
    if (!localPath || isRecycleBinPath(localPath)) continue;
    const key = comparablePath(localPath);
    const inFolder = byFolder.get(key) ?? byAncestor.get(key);
    if (!inFolder) continue;
    report.albums += 1;
    if (inFolder.size > 1) {
      report.mixed.push(album.name);
      continue;
    }
    const [[editionMbid, file]] = inFolder;
    const found = album.releaseMbid?.toLowerCase() ?? null;
    const right = found
      ? found === editionMbid || await runRead("isEditionOf", found, file.release_group)
      : false;
    if (!right) {
      report.misidentified.push({ kind: "album", title: album.name });
      if (fix) await attempt(report, () => jellyfin.readAgain(album.id));
    }
  }
  return report;
}

export const compareWithServer = (server: MediaServer, fix: boolean): Promise<ServerMatchReport> =>
  server === "plex" ? comparePlex(fix) : compareJellyfin(fix);

const count = (total: number, one: string, many: string) => `${total} ${total === 1 ? one : many}`;
const named = (titles: string[]) => titles.length > 5
  ? `${titles.slice(0, 5).join(", ")} and ${titles.length - 5} more`
  : titles.join(", ");

/** What a person wants to know about it. */
export function describeReport(report: ServerMatchReport, fix: boolean): string {
  const problems = report.split.length + report.misidentified.length;
  return [
    `Compared ${count(report.albums, "album", "albums")}.`,
    problems === 0 && report.albums > 0 ? "Each has the right MusicBrainz ID and is shown once." : "",
    report.split.length > 0 ? `Shown more than once: ${named(report.split.map(({ title }) => title))}.` : "",
    report.misidentified.length > 0 ? `Without the right MusicBrainz ID: ${named(report.misidentified.map(({ title }) => title))}.` : "",
    fix && problems > 0 ? `${count(report.fixed, "repair", "repairs")} done.` : "",
    report.mixed.length > 0 ? `Several editions together in one album, which only you can split: ${named(report.mixed)}.` : "",
    report.errors.length > 0 ? `${count(report.errors.length, "repair", "repairs")} failed: ${report.errors[0]}` : "",
  ].filter(Boolean).join(" ");
}
