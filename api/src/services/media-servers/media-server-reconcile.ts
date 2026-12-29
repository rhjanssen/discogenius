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

export interface ReconcileOptions {
  isCancelled?: () => boolean;
  onProgress?: (progress: number, description: string) => void;
  yieldToEventLoop?: () => Promise<void>;
}

const emptyReport = (): ServerMatchReport => ({ albums: 0, split: [], misidentified: [], mixed: [], fixed: 0, errors: [] });

function checkCancelled(options?: ReconcileOptions): void {
  if (options?.isCancelled?.()) throw new Error("Media server comparison cancelled");
}

function createProgressReporter(onProgress?: (progress: number, description: string) => void) {
  let highest = 0;
  return (progress: number, description: string) => {
    if (!onProgress) return;
    const clamped = Math.max(highest, Math.min(99, Math.round(progress)));
    highest = clamped;
    onProgress(clamped, description);
  };
}

/** One failing item must not keep the rest from being repaired. */
async function attempt(report: ServerMatchReport, work: () => Promise<void>, options?: ReconcileOptions): Promise<void> {
  checkCancelled(options);
  try {
    await work();
    report.fixed += 1;
  } catch (error) {
    checkCancelled(options);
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

async function comparePlex(fix: boolean, options?: ReconcileOptions): Promise<ServerMatchReport> {
  const reportProgress = createProgressReporter(options?.onProgress);
  checkCancelled(options);
  reportProgress(5, "Loading library catalog for Plex comparison");

  const config = getConfigSection("media_servers")!;
  const plex = new PlexClient(config.plex_url, config.plex_token);
  const folders = mediaServerFolders("plex", { enabledOnly: true });
  const [identified, releaseGroups] = await Promise.all([
    runRead("identifiedFiles"),
    runRead("editionReleaseGroups"),
  ]);
  checkCancelled(options);

  const files = new Map<string, IdentifiedFile>();
  for (let i = 0; i < identified.length; i++) {
    const file = identified[i];
    if (!isRecycleBinPath(file.file_path)) {
      files.set(comparablePath(file.file_path), file);
    }
    if ((i + 1) % 5_000 === 0) {
      checkCancelled(options);
      if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    }
  }

  const report = emptyReport();
  reportProgress(10, "Loading Plex libraries");
  const sections = (await plex.getSections()).filter((section) => section.type === "artist"
    && section.locations.some((location) => folders.some(({ remote }) => isInside(remote, location))));
  checkCancelled(options);

  const sectionSpan = 80 / Math.max(1, sections.length);

  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
    const section = sections[sectionIndex];
    const sectionBase = 15 + sectionIndex * sectionSpan;
    checkCancelled(options);
    reportProgress(sectionBase, `Scanning Plex tracks in ${section.title}`);

    const albums = new Map<string, Shown>();
    const artists = new Map<string, Shown>();
    let tracksSeen = 0;
    for await (const track of plex.tracks(section.key)) {
      checkCancelled(options);
      tracksSeen += 1;
      const file = track.files
        .map((name) => toLocalFolder(name, folders))
        .filter((local): local is string => local !== null && !isRecycleBinPath(local))
        .map((local) => files.get(comparablePath(local)))
        .find(Boolean);
      if (file) {
        note(albums, track.albumKey, `${file.library}:${file.edition}`, file);
        if (file.artist !== VARIOUS_ARTISTS_MBID) note(artists, track.artistKey, file.artist, file);
      }
      if (tracksSeen % 1_000 === 0) {
        const fraction = Math.min(0.95, tracksSeen / Math.max(1, files.size));
        reportProgress(sectionBase + sectionSpan * 0.5 * fraction, `Scanning Plex tracks in ${section.title} (${tracksSeen.toLocaleString()} scanned)`);
        if (options?.yieldToEventLoop) await options.yieldToEventLoop();
      }
    }
    reportProgress(sectionBase + sectionSpan * 0.5, `Scanned ${tracksSeen.toLocaleString()} Plex tracks in ${section.title}`);
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    report.albums += albums.size;

    const check = async (
      kind: Kind,
      shown: Map<string, Shown>,
      items: PlexLibraryItem[],
      phaseBase: number,
      phaseSpan: number,
    ) => {
      checkCancelled(options);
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
      const total = byIdentity.size;
      let processed = 0;
      const label = kind === "album" ? "albums" : "artists";
      for (const group of byIdentity.values()) {
        checkCancelled(options);
        const [{ item, file }, ...others] = group.sort((left, right) => right.tracks - left.tracks);
        if (others.length > 0) {
          report.split.push({ kind, title: item.title });
          if (fix) {
            await attempt(report, () => plex.mergeItems(section.key, item.ratingKey, others.map((other) => other.item.ratingKey)), options);
          }
        }
        const wanted = kind === "album" ? file.edition : file.artist;
        const found = extractMusicBrainzIdFromPlexGuids(item.guid, item.guids);
        // Which edition of the album Plex took does not change what it shows.
        const right = found
          ? found === wanted || (kind === "album" && releaseGroups.get(found) === file.release_group)
          : !isLocalPlexGuid(item.guid);
        if (!right) {
          report.misidentified.push({ kind, title: item.title });
          if (fix) {
            await attempt(report, async () => {
              await plex.fixMatch(item.ratingKey, wanted, item.title);
              checkCancelled(options);
              await plex.refreshItem(item.ratingKey);
            }, options);
          }
        }
        processed += 1;
        if (fix || processed === total || processed % 50 === 0) {
          reportProgress(
            phaseBase + phaseSpan * (processed / Math.max(1, total)),
            `${fix ? "Comparing and repairing" : "Comparing"} Plex ${label} in ${section.title} (${processed}/${total})`,
          );
          if (options?.yieldToEventLoop) await options.yieldToEventLoop();
        }
      }
    };

    reportProgress(sectionBase + sectionSpan * 0.5, `Loading Plex artists in ${section.title}`);
    const plexArtists = await plex.listArtists(section.key, { isCancelled: options?.isCancelled });
    // With the full credit as album artist, "A & B" is an artist of its own in Plex
    // and not a second A.
    if (getConfigSection("metadata").album_artist_mode !== "picard") await check("artist", artists, plexArtists, sectionBase + sectionSpan * 0.5, sectionSpan * 0.2);

    reportProgress(sectionBase + sectionSpan * 0.7, `Loading Plex albums in ${section.title}`);
    const plexAlbums = await plex.listAlbums(section.key, { isCancelled: options?.isCancelled });
    await check("album", albums, plexAlbums, sectionBase + sectionSpan * 0.7, sectionSpan * 0.3);
  }
  return report;
}

/** Jellyfin makes one album of one folder, so only the identity can be wrong; the files' own tags have the right one. */
async function compareJellyfin(fix: boolean, options?: ReconcileOptions): Promise<ServerMatchReport> {
  const reportProgress = createProgressReporter(options?.onProgress);
  checkCancelled(options);
  reportProgress(5, "Loading library catalog for Jellyfin comparison");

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
  const [identified, releaseGroups] = await Promise.all([
    runRead("identifiedFiles"),
    runRead("editionReleaseGroups"),
  ]);
  checkCancelled(options);

  for (let i = 0; i < identified.length; i++) {
    const file = identified[i];
    if (!isRecycleBinPath(file.file_path)) {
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
    if ((i + 1) % 5_000 === 0) {
      checkCancelled(options);
      if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    }
  }

  const report = emptyReport();
  reportProgress(15, "Loading Jellyfin albums");
  const jellyfinAlbums = await jellyfin.listAlbums({ isCancelled: options?.isCancelled });
  checkCancelled(options);

  const total = jellyfinAlbums.length;
  for (let index = 0; index < total; index++) {
    checkCancelled(options);
    const album = jellyfinAlbums[index];
    const localPath = album.path ? toLocalFolder(album.path, folders) : null;
    if (localPath && !isRecycleBinPath(localPath)) {
      const key = comparablePath(localPath);
      const inFolder = byFolder.get(key) ?? byAncestor.get(key);
      if (inFolder) {
        report.albums += 1;
        if (inFolder.size > 1) {
          report.mixed.push(album.name);
        } else {
          const [[editionMbid, file]] = inFolder;
          const found = album.releaseMbid?.toLowerCase() ?? null;
          const right = found
            ? found === editionMbid || releaseGroups.get(found) === file.release_group
            : false;
          if (!right) {
            report.misidentified.push({ kind: "album", title: album.name });
            if (fix) await attempt(report, () => jellyfin.readAgain(album.id), options);
          }
        }
      }
    }
    const processed = index + 1;
    if (fix || processed === total || processed % 50 === 0) {
      reportProgress(
        20 + 75 * (processed / Math.max(1, total)),
        `${fix ? "Comparing and repairing" : "Comparing"} Jellyfin albums (${processed}/${total})`,
      );
      if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    }
  }
  return report;
}

export const compareWithServer = (
  server: MediaServer,
  fix: boolean,
  options?: ReconcileOptions,
): Promise<ServerMatchReport> =>
  server === "plex" ? comparePlex(fix, options) : compareJellyfin(fix, options);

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
