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
import { albumCoverLocalUrl, mediaCoverProxyUrl } from "../metadata/media-cover-service.js";
import { streamingProviderManager } from "../providers/index.js";
import type { ProviderImportSource, ProviderTrack, StreamingProvider } from "../providers/streaming-provider.js";
import { SharedRead } from "../../utils/shared-read.js";
import { recordingsCompatible } from "./coverage-identity.js";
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
  const shelves = PLAYLIST_SHELVES.map((kind) => ({
    kind,
    playlists: offered.filter(({ shelf }) => shelf === kind)
      .map(({ shelf: _, ...playlist }) => ({ ...playlist, image: cardImage(playlist), followed: Boolean(findFollowed(playlist)) })),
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

const hasFile = (alias: string) => `EXISTS (
  SELECT 1 FROM TrackFiles file WHERE file.recording_id = ${alias} AND file.file_class = 'audio' AND file.missing_since IS NULL
)`;

/**
 * The recording in the catalogue that this track is: what the matcher decided
 * for the track or for its ISRC, else a recording of the artist with the same
 * title, version and length. MusicBrainz can have the same music more than
 * once; then the one you have goes first, and after that the one you want.
 */
function findRecording(track: Omit<TrackRow, "recording_id" | "position" | "requested" | "cover">, provider: string): number | null {
  const matched = db.prepare(`
    SELECT match.recording_id
    FROM ProviderItems item
    JOIN ProviderTrackMatches match ON match.provider_track_item_id = item.id AND match.match_state = 'accepted'
    WHERE item.provider = ? AND item.entity_type = 'track' AND item.provider_id = ?
    UNION
    SELECT match.recording_id
    FROM json_each(?) service
    CROSS JOIN ProviderItems item ON item.provider = service.value AND item.isrc = ? AND item.entity_type = 'track'
    JOIN ProviderTrackMatches match
      ON match.provider_track_item_id = item.id AND match.match_state = 'accepted' AND match.method = 'external_id'
  `).pluck().all(
    provider, track.provider_track_id,
    JSON.stringify(streamingProviderManager.getAllStreamingProviders().map(({ id }) => id)), track.isrc,
  ) as number[];

  // On our own lists a track goes by the id of its recording.
  const listed = provider === OWN_PLAYLISTS.id
    ? db.prepare("SELECT id, length_ms FROM Recordings WHERE mbid = ?").get(track.provider_track_id) as { id: number; length_ms: number | null } | undefined
    : undefined;
  if (listed) matched.push(listed.id);
  const lengthMs = track.duration * 1000 || (listed?.length_ms ?? 0);
  const wanted = { recordingId: 0, title: track.title, lengthMs };
  const sameArtist = db.prepare(`
    SELECT DISTINCT recording.id AS recordingId, recording.title, recording.disambiguation, recording.length_ms AS lengthMs
    FROM ArtistMetadata artist
    CROSS JOIN RecordingArtistCredits credit ON credit.artist_id = artist.id
    CROSS JOIN Recordings recording ON recording.id = credit.recording_id
    WHERE artist.name = ? COLLATE NOCASE AND recording.is_video = 0
      AND recording.length_ms BETWEEN ? * 0.97 AND ? * 1.03
  `).all(track.artist_name, lengthMs, lengthMs) as Array<{ recordingId: number; title: string; disambiguation: string | null; lengthMs: number }>;
  const similar = sameArtist.filter((recording) => recordingsCompatible(wanted, recording).compatible).map(({ recordingId }) => recordingId);

  return (db.prepare(`
    SELECT candidate.value
    FROM json_each(?) candidate
    ORDER BY ${hasFile("candidate.value")} DESC,
      EXISTS (
        SELECT 1 FROM Tracks track JOIN LibraryEditions monitored ON monitored.edition_id = track.album_edition_id
        WHERE track.recording_id = candidate.value
      ) DESC,
      candidate.key
    LIMIT 1
  `).pluck().get(JSON.stringify([...matched, ...similar])) as number | undefined) ?? null;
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
    return (await discovered.read() ?? []).map((track, index) => {
      const row = {
        provider_track_id: track.recordingMbid,
        title: track.title,
        artist_name: track.artistName,
        artist_provider_id: track.artistMbid,
        album_title: track.albumTitle,
        isrc: null,
        duration: Math.round(track.durationMs / 1000),
      };
      return { ...row, position: index + 1, recording_id: findRecording(row, key.provider), requested: null, cover: track.cover };
    });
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
  const rows: TrackRow[] = [];
  const pause = sliceWork();
  for (const track of listed) {
    if (track.isVideo || !track.title) continue;
    await pause();
    const row = {
      provider_track_id: track.providerId,
      title: titleOf(track),
      artist_name: track.artist.name,
      artist_provider_id: track.artist.providerId,
      album_title: track.album.title,
      isrc: track.isrc ?? null,
      duration: Math.round(track.duration),
    };
    const imageId = track.album.cover;
    // Some services give an address, others an id to make one from.
    const cover = imageId ? await provider.getArtworkUrl?.({ entityType: "album", imageId, size: COVER_SIZE }) ?? imageId : null;
    rows.push({ ...row, position: rows.length + 1, recording_id: findRecording(row, key.provider), requested: null, cover });
  }
  return rows;
}

/** The artist in your library that the service's artist was matched with. */
function followedArtist(provider: string, providerArtistId: string): string | null {
  if (provider === OWN_PLAYLISTS.id) {
    return (db.prepare(`
      SELECT artist.mbid FROM ArtistMetadata artist
      JOIN LibraryArtists followed ON followed.artist_metadata_id = artist.id
      WHERE artist.mbid = ? LIMIT 1
    `).pluck().get(providerArtistId) as string | undefined) ?? null;
  }
  return (db.prepare(`
    SELECT artist.mbid
    FROM ProviderItems item
    JOIN ProviderArtistMatches match ON match.provider_artist_item_id = item.id AND match.match_state = 'accepted'
    JOIN LibraryArtists followed ON followed.artist_metadata_id = match.artist_id
    JOIN ArtistMetadata artist ON artist.id = match.artist_id
    WHERE item.provider = ? AND item.entity_type = 'artist' AND item.provider_id = ?
    LIMIT 1
  `).pluck().get(provider, providerArtistId) as string | undefined) ?? null;
}

function describeTrack(provider: string, track: TrackRow): PlaylistTrackContract {
  const album = track.recording_id === null ? undefined : db.prepare(`
    SELECT album.mbid AS albumMbid, album.title AS albumTitle, track.mbid AS trackMbid,
      COALESCE(recording.artist_mbid, album.artist_mbid) AS artistMbid, recording.length_ms AS lengthMs,
      (monitored.id IS NULL) = 0 AS monitored, ${hasFile("recording.id")} AS downloaded
    FROM Recordings recording
    JOIN Tracks track ON track.recording_id = recording.id
    JOIN AlbumEditions edition ON edition.id = track.album_edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    LEFT JOIN LibraryEditions monitored ON monitored.edition_id = edition.id
    WHERE recording.id = ?
    ORDER BY monitored DESC, album.title = ? COLLATE NOCASE DESC, album.first_release_date IS NULL, album.first_release_date
    LIMIT 1
  `).get(track.recording_id, track.album_title) as {
    albumMbid: string; albumTitle: string; trackMbid: string; artistMbid: string | null; lengthMs: number | null; monitored: number; downloaded: number;
  } | undefined;
  return {
    position: track.position,
    providerTrackId: track.provider_track_id,
    title: track.title,
    artistName: track.artist_name,
    providerArtistId: track.artist_provider_id,
    artistMbid: album ? album.artistMbid : followedArtist(provider, track.artist_provider_id),
    albumTitle: album?.albumTitle ?? track.album_title,
    albumMbid: album?.albumMbid ?? null,
    trackMbid: album?.trackMbid ?? null,
    cover: album ? albumCoverLocalUrl({ albumMbid: album.albumMbid }) : mediaCoverProxyUrl(track.cover),
    duration: track.duration || Math.round((album?.lengthMs ?? 0) / 1000),
    state: !album ? "unknown" : album.downloaded ? "downloaded" : album.monitored ? "wanted" : "available",
  };
}

/** The catalogue grows between two refreshes, for one when you add an artist of the playlist. */
async function recogniseNewMusic(provider: string, tracks: TrackRow[]): Promise<TrackRow[]> {
  const pause = sliceWork();
  for (const track of tracks) {
    if (track.recording_id !== null) continue;
    await pause();
    track.recording_id = findRecording(track, provider);
  }
  return tracks;
}

/** A followed playlist as it was read last time; another one straight from the service. */
export async function getPlaylist(key: PlaylistKey): Promise<PlaylistDetailContract> {
  const followed = findFollowed(key);
  const offered = followed ? null : await offeredPlaylist(key);
  const tracks = followed
    ? await recogniseNewMusic(key.provider, db.prepare("SELECT * FROM PlaylistTracks WHERE playlist_id = ? ORDER BY position").all(followed.id) as TrackRow[])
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
    tracks: tracks.map((track) => describeTrack(key.provider, track)),
  };
}

/**
 * Ask for what is new on the list, each thing once. A track that is in the
 * catalogue is downloaded: from the best known source, else as the service of
 * the playlist has it. Of another one only the artist can be added.
 */
async function requestNewMusic(playlist: PlaylistRow): Promise<void> {
  if (playlist.download_mode === "off" || playlist.provider === OWN_PLAYLISTS.id) return;
  const rows = db.prepare("SELECT * FROM PlaylistTracks WHERE playlist_id = ? AND requested IS NOT 'track' ORDER BY position")
    .all(playlist.id) as TrackRow[];
  const pause = sliceWork();
  const downloads: Array<{ track: PlaylistTrackContract; queue: () => void }> = [];
  const strangers: PlaylistTrackContract[] = [];
  for (const row of rows) {
    await pause();
    const track = describeTrack(playlist.provider, row);
    if (track.state === "available") {
      const wanted = { releaseGroupMbid: track.albumMbid!, canonicalTrackMbid: track.trackMbid, canonicalRecordingMbid: null };
      const offer = await findTrackOffer(wanted) ?? { provider: playlist.provider, providerTrackId: row.provider_track_id, quality: null };
      downloads.push({
        track,
        queue: () => queueTrackDownload(offer, { ...wanted, title: track.title, artist: track.artistName, albumId: track.albumMbid }),
      });
    } else if (playlist.download_mode === "artists" && !row.requested && track.state === "unknown" && track.providerArtistId && !track.artistMbid) {
      strangers.push(track);
    }
  }

  await withSqliteWriteGate(() => db.transaction(() => {
    const requested = db.prepare("UPDATE PlaylistTracks SET requested = ? WHERE playlist_id = ? AND position = ?");
    for (const { track, queue } of downloads) {
      queue();
      requested.run("track", playlist.id, track.position);
    }
    if (strangers.length === 0) return;
    CommandQueueManager.push(CommandNames.ImportProviderArtists, {
      providerId: playlist.provider,
      importCategory: playlist.category,
      importListId: playlist.category === "favorite-tracks" ? undefined : playlist.list_id,
      importLabel: playlist.title,
      importArtistIds: [...new Set(strangers.map(({ providerArtistId }) => providerArtistId))],
    }, undefined, CommandPriority.Normal, CommandTrigger.Scheduled);
    for (const track of strangers) requested.run("artist", playlist.id, track.position);
  })(), "playlists:request");
}

/** Follow a playlist, or read one that is followed again. */
export async function followPlaylist(key: PlaylistKey, downloadMode?: PlaylistDownloadMode): Promise<void> {
  const { title, image } = await offeredPlaylist(key);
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
  })(), "playlists:follow");
  const playlist = findFollowed(key)!;
  await writePlaylistFile(playlist);
  await requestNewMusic(playlist);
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
  const files = db.prepare(`
    SELECT track.title, track.artist_name, track.duration, (
      SELECT file.file_path FROM TrackFiles file
      WHERE file.library_id = ? AND file.recording_id = track.recording_id AND file.file_class = 'audio' AND file.missing_since IS NULL
      ORDER BY file.id LIMIT 1
    ) AS file_path
    FROM PlaylistTracks track WHERE track.playlist_id = ? ORDER BY track.position
  `).all(library.libraryId, playlist.id) as Array<{ title: string; artist_name: string; duration: number; file_path: string | null }>;
  const entries = files.flatMap((file) => file.file_path ? [
    `#EXTINF:${file.duration},${file.artist_name} - ${file.title}`,
    path.relative(folder, file.file_path).split(path.sep).join("/"),
  ] : []);

  if (playlist.file_path && (playlist.file_path !== filePath || !entries.length)) fs.rmSync(playlist.file_path, { force: true });
  if (entries.length) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(`${filePath}.tmp`, ["#EXTM3U", `#PLAYLIST:${playlist.title}`, ...entries, ""].join("\n"));
    fs.renameSync(`${filePath}.tmp`, filePath);
  }
  await withSqliteWriteGate(
    () => db.prepare("UPDATE Playlists SET file_path = ? WHERE id = ?").run(entries.length ? filePath : null, playlist.id),
    "playlists:file",
  );
}

/** Read every followed playlist again. One that fails keeps its tracks and says why. */
export async function syncFollowedPlaylists(): Promise<void> {
  for (const playlist of getFollowedPlaylists()) {
    try {
      await followPlaylist(playlist);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[Playlists] "${playlist.title}" could not be read:`, message);
      const row = findFollowed(playlist);
      if (!row) continue;
      await withSqliteWriteGate(() => db.prepare("UPDATE Playlists SET sync_error = ? WHERE id = ?").run(message, row.id), "playlists:error");
      await writePlaylistFile(row);
    }
  }
}
