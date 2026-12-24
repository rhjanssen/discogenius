import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type {
  PlaylistCategory,
  PlaylistContract,
  PlaylistDetailContract,
  PlaylistDownloadMode,
  PlaylistKey,
  PlaylistShelvesContract,
  PlaylistTrackContract,
} from "../../contracts/playlists.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { cleanFileName } from "../config/naming.js";
import { runRead } from "../database/read-workers.js";
import { streamingProviderManager } from "../providers/index.js";
import type { ProviderTrack, StreamingProvider } from "../providers/streaming-provider.js";
import { recordingsCompatible } from "./coverage-identity.js";
import { audioLibraries, findTrackOffer, queueTrackDownload } from "./track-download-service.js";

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

type Shelf = { title: string; playlists: Array<Omit<PlaylistContract, "followed">> };
const shelvesByProvider = new Map<string, { shelves: Shelf[]; staleAt: number }>();

async function ownShelves(): Promise<Shelf[]> {
  const mixes = await runRead("libraryMixes");
  if (!mixes.length) return [];
  return [{
    title: "Made from your library",
    playlists: mixes.map((mix) => ({ ...mix, provider: OWN_PLAYLISTS.id, category: "mix", trackCount: null })),
  }];
}

async function providerShelves(provider: StreamingProvider): Promise<Shelf[]> {
  const known = shelvesByProvider.get(provider.id);
  if (known && known.staleAt > Date.now()) return known.shelves;
  const sources = await provider.listImportSources?.() ?? [];
  const shelves = sources.flatMap((source): Shelf[] => {
    const { category, label } = source;
    if (category !== "playlist" && category !== "mix" && category !== "favorite-tracks") return [];
    const lists = category === "favorite-tracks" ? [{ id: FAVORITES_ID, title: label }] : source.lists ?? [];
    return [{
      title: category === "favorite-tracks" ? "Favorite tracks" : label,
      playlists: lists.map((list) => ({
        provider: provider.id,
        category,
        listId: list.id,
        title: list.title,
        image: list.image ?? null,
        trackCount: list.itemCount ?? null,
      })),
    }];
  });
  shelvesByProvider.set(provider.id, { shelves, staleAt: Date.now() + SHELVES_FRESH_FOR_MS });
  return shelves;
}

/** Every playlist the connected services offer; services that name a shelf the same share it. */
export async function getPlaylistShelves(): Promise<PlaylistShelvesContract> {
  const providers = streamingProviderManager.getAllStreamingProviders()
    .filter((provider) => provider.getTracksForImportSource && (!provider.isAuthenticated || provider.isAuthenticated()));
  const sources = [{ ...OWN_PLAYLISTS, shelves: ownShelves }, ...providers.map((provider) => ({
    name: provider.name, shelves: () => providerShelves(provider),
  }))];
  const answers = await Promise.allSettled(sources.map(({ shelves }) => shelves()));
  const unavailable: string[] = [];
  const shelves = new Map<string, PlaylistContract[]>();
  answers.forEach((answer, index) => {
    if (answer.status === "rejected") {
      console.warn(`[Playlists] ${sources[index].name} did not list its playlists:`, answer.reason instanceof Error ? answer.reason.message : answer.reason);
      unavailable.push(sources[index].name);
      return;
    }
    for (const { title, playlists } of answer.value) {
      const offered = playlists.map((playlist) => ({ ...playlist, followed: Boolean(findFollowed(playlist)) }));
      shelves.set(title, [...shelves.get(title) ?? [], ...offered]);
    }
  });
  return { unavailable, shelves: [...shelves].map(([title, playlists]) => ({ title, playlists })) };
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
    image: row.image,
    trackCount: row.track_count,
    followed: true,
  }));
}

async function offeredPlaylist(key: PlaylistKey): Promise<Omit<PlaylistContract, "followed">> {
  const shelves = key.provider === OWN_PLAYLISTS.id ? await ownShelves() : await providerShelves(playlistProvider(key.provider));
  const playlist = shelves.flatMap((shelf) => shelf.playlists)
    .find((candidate) => candidate.category === key.category && candidate.listId === key.listId);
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
function findRecording(track: Omit<TrackRow, "recording_id" | "position" | "requested">, provider: string): number | null {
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

  const lengthMs = track.duration * 1000;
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
    }));
  }
  const listed = await playlistProvider(key.provider).getTracksForImportSource({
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
    rows.push({ ...row, position: rows.length + 1, recording_id: findRecording(row, key.provider), requested: null });
  }
  return rows;
}

/** The artist in your library that the service's artist was matched with. */
function followedArtist(provider: string, providerArtistId: string): string | null {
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
      COALESCE(recording.artist_mbid, album.artist_mbid) AS artistMbid,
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
    albumMbid: string; albumTitle: string; trackMbid: string; artistMbid: string | null; monitored: number; downloaded: number;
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
    duration: track.duration,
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
  return {
    ...key,
    title: followed?.title ?? offered!.title,
    image: followed ? followed.image : offered!.image,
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
        (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, isrc, duration, recording_id, requested)
      VALUES (${id}, @position, @provider_track_id, @title, @artist_name, @artist_provider_id, @album_title, @isrc, @duration, @recording_id, @requested)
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
 * The tracks you have, as an .m3u8 in the stereo library: Jellyfin and most
 * players read it from there.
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
