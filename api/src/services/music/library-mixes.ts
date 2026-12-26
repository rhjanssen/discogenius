import { createHash } from "node:crypto";
import { db } from "../../database.js";
import { parseJsonStringList } from "../../utils/json.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { imageContainerFromImagesColumn, mapArtistArtworkToLocalUrl } from "../metadata/media-cover-service.js";

const MIX_SIZE = 50;
const TOP_TRACKS_PER_ARTIST = 20;
const GENRE_MIXES = 12;
/** With fewer artists a genre mix repeats itself every week. */
const MIN_GENRE_ARTISTS = 8;
const NEW_MUSIC_DAYS = 90;

export interface LibraryMix {
  listId: string;
  title: string;
  image: string | null;
}

export interface MixTrack {
  recordingId: number;
  recordingMbid: string;
  title: string;
  artistName: string;
  artistMbid: string;
  albumTitle: string;
  durationMs: number;
}

type Artist = { id: number; mbid: string; name: string; genres: string[]; images: string | null };

const DAY_MS = 86_400_000;
/** Weeks since 1970, from Monday to Monday. */
const weekOf = (now: number) => Math.floor((now / DAY_MS + 3) / 7);

/** An order that looks random, and is the same for a whole week. */
export function weeklyOrder<Item>(items: Item[], list: string, idOf: (item: Item) => number | string, now = Date.now()): Item[] {
  const keyed = items.map((item) => ({ item, key: createHash("sha1").update(`${weekOf(now)}:${list}:${idOf(item)}`).digest("hex") }));
  return keyed.sort((a, b) => a.key < b.key ? -1 : 1).map(({ item }) => item);
}

function artistsWithMusic(): Artist[] {
  const rows = db.prepare(`
    SELECT artist.id, artist.mbid, artist.name, artist.images, artist.genres
    FROM ArtistMetadata artist
    WHERE artist.id IN (SELECT artist_metadata_id FROM LibraryArtists)
      AND EXISTS (SELECT 1 FROM TrackFiles file WHERE file.artist_metadata_id = artist.id AND file.file_type = 'track')
  `).all() as Array<Omit<Artist, "genres"> & { genres: string | null }>;
  return rows.map((row) => ({ ...row, genres: parseJsonStringList(row.genres) }));
}

function largestGenres(artists: Artist[]): string[] {
  const counts = new Map<string, number>();
  for (const genre of artists.flatMap(({ genres }) => genres)) counts.set(genre, (counts.get(genre) ?? 0) + 1);
  return [...counts]
    .filter(([, count]) => count >= MIN_GENRE_ARTISTS)
    .sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b))
    .slice(0, GENRE_MIXES)
    .map(([genre]) => genre);
}

const GENRE_PREFIX = "genre:";

function artistsOf(listId: string, artists: Artist[]): Artist[] {
  if (!listId.startsWith(GENRE_PREFIX)) return artists;
  return artists.filter(({ genres }) => genres.includes(listId.slice(GENRE_PREFIX.length)));
}

/** The playlists Discogenius makes from the music you have. */
export function listLibraryMixes(now = Date.now()): LibraryMix[] {
  const artists = artistsWithMusic();
  if (!artists.length) return [];
  const mixes = [
    { listId: "weekly", title: "Weekly mix" },
    { listId: "new", title: "New music" },
    ...largestGenres(artists).map((genre) => ({ listId: `${GENRE_PREFIX}${genre}`, title: `${genre} mix` })),
  ];
  return mixes.map((mix) => {
    let image: string | null = null;
    for (const artist of weeklyOrder(artistsOf(mix.listId, artists), mix.listId, ({ id }) => id, now)) {
      const candidate = mapArtistArtworkToLocalUrl({
        artistMbid: artist.mbid,
        servarrMetadataData: imageContainerFromImagesColumn(artist.images),
        preferredCoverTypes: "poster",
      });
      if (candidate) {
        image = candidate;
        break;
      }
    }
    return { ...mix, image };
  });
}

const TRACK_COLUMNS = `recording.id AS recordingId, recording.mbid AS recordingMbid, track.title,
  artist.name AS artistName, artist.mbid AS artistMbid, album.title AS albumTitle,
  COALESCE(track.length_ms, recording.length_ms, 0) AS durationMs`;

/** One popular song of each new album you have, the newest album first. */
function newMusic(now: number): MixTrack[] {
  return db.prepare(`
    SELECT ${TRACK_COLUMNS}
    FROM Albums album
    JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
    JOIN Tracks track ON track.id = (
      SELECT song.id FROM TrackFiles file
      JOIN Tracks song ON song.id = file.track_id
      JOIN Recordings heard ON heard.id = song.recording_id
      WHERE file.release_group_id = album.id AND file.file_type = 'track' AND file.missing_since IS NULL
      ORDER BY COALESCE(heard.popularity, 0) DESC, song.medium_position, song.position LIMIT 1
    )
    JOIN Recordings recording ON recording.id = track.recording_id
    WHERE (album.first_release_date IS NULL) = 0
      AND album.first_release_date BETWEEN ? AND ? AND length(album.first_release_date) = 10
      AND album.artist_metadata_id IN (SELECT artist_metadata_id FROM LibraryArtists)
    ORDER BY album.first_release_date DESC, album.id
    LIMIT ?
  `).all(new Date(now - NEW_MUSIC_DAYS * DAY_MS).toISOString().slice(0, 10), new Date(now).toISOString().slice(0, 10), MIX_SIZE) as MixTrack[];
}

/** Null when there is no such mix. The answer stays the same from Monday to Sunday. */
export function readLibraryMix(listId: string, now = Date.now()): MixTrack[] | null {
  if (listId === "new") return newMusic(now);
  if (listId !== "weekly" && !listId.startsWith(GENRE_PREFIX)) return null;
  const topTracksBatch = db.prepare(`
    SELECT top.artist_metadata_id AS artistId, ${TRACK_COLUMNS}
    FROM ArtistTopTracks top
    JOIN ArtistMetadata artist ON artist.id = top.artist_metadata_id
    JOIN Tracks track ON track.id = top.track_id
    JOIN Recordings recording ON recording.id = track.recording_id
    JOIN AlbumEditions edition ON edition.id = track.album_edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    WHERE top.artist_metadata_id IN ${SQL_JSON_LIST} AND top.rank <= ${TOP_TRACKS_PER_ARTIST}
      AND EXISTS (
        SELECT 1 FROM TrackFiles file
        WHERE file.recording_id = recording.id AND file.file_type = 'track' AND file.missing_since IS NULL
      )
  `);
  const ordered = weeklyOrder(artistsOf(listId, artistsWithMusic()), listId, ({ id }) => id, now);
  const chosen = new Map<number, MixTrack>();
  const batchSongs = (artistIds: number[]) => {
    const byArtist = new Map<number, MixTrack[]>();
    if (artistIds.length === 0) return byArtist;
    const rows = topTracksBatch.all(jsonList(artistIds)) as Array<MixTrack & { artistId: number }>;
    for (const { artistId, ...track } of rows) {
      const bucket = byArtist.get(artistId) ?? [];
      bucket.push(track);
      byArtist.set(artistId, bucket);
    }
    for (const [artistId, tracks] of byArtist) {
      byArtist.set(artistId, weeklyOrder(tracks, listId, ({ recordingId }) => recordingId, now));
    }
    return byArtist;
  };

  // One song of every artist before anyone gets a second one; fetch in
  // MIX_SIZE batches so the common case runs a single SQL query.
  const waiting: Array<{ songs: MixTrack[] }> = [];
  let cursor = 0;
  const loadNextBatch = () => {
    const slice = ordered.slice(cursor, cursor + MIX_SIZE);
    cursor += slice.length;
    const loaded = batchSongs(slice.map(({ id }) => id));
    for (const artist of slice) {
      const songs = loaded.get(artist.id);
      if (songs?.length) waiting.push({ songs });
    }
  };
  loadNextBatch();
  while (chosen.size < MIX_SIZE) {
    if (waiting.length === 0) {
      if (cursor >= ordered.length) break;
      loadNextBatch();
      if (waiting.length === 0) continue;
    }
    for (let i = 0; i < waiting.length && chosen.size < MIX_SIZE; i += 1) {
      const song = waiting[i].songs.shift();
      if (song) chosen.set(song.recordingId, song);
    }
    for (let i = waiting.length - 1; i >= 0; i -= 1) {
      if (waiting[i].songs.length === 0) waiting.splice(i, 1);
    }
    if (waiting.length === 0 && cursor < ordered.length) loadNextBatch();
  }
  return [...chosen.values()];
}
