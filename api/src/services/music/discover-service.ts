import { db } from "../../database.js";
import type {
  DiscoverAlbumContract,
  DiscoverArtistContract,
  FollowedReleasesContract,
  PopularMusicContract,
  SimilarArtistContract,
  SimilarArtistsContract,
} from "../../contracts/discover.js";
import { getConfigSection } from "../config/config.js";
import { readArtistRadio, readListenerCounts, readRecordings, readSimilarArtists, requestListenBrainz, type ListenBrainzRecording } from "../metadata/listenbrainz.js";
import {
  albumCoverLocalUrl,
  imageContainerFromImagesColumn,
  mediaCoverProxyUrl,
} from "../metadata/media-cover-service.js";
import { weeklyOrder } from "./library-mixes.js";

const FRESH_FOR_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 15 * 60 * 1000;
const DAY_MS = 86_400_000;
const SECTION_SIZE = 40;
const PLAYLIST_SIZE = 50;
/** The fans of one group can fill a whole chart. */
const SONGS_PER_ARTIST = 2;
const RADIOS_ASKED = 10;
const FRESH_RELEASE_DAYS = 14;
const FOLLOWED_RELEASE_DAYS = 180;
/** Another part of the artists you follow every week, so the suggestions change too. */
const ARTISTS_ASKED_ABOUT = 30;
const REASONS_SHOWN = 2;

const day = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);

type FollowedRow = {
  mbid: string;
  title: string;
  artist_name: string;
  artist_mbid: string;
  release_date: string;
  type: string | null;
  images: string | null;
  monitored: number;
};

function followedReleases(range: { from: string; before: string; newestFirst: boolean }): DiscoverAlbumContract[] {
  const rows = db.prepare(`
    SELECT
      album.mbid,
      album.title,
      artist.name AS artist_name,
      artist.mbid AS artist_mbid,
      album.first_release_date AS release_date,
      album.primary_type AS type,
      album.images,
      EXISTS (
        SELECT 1 FROM LibraryAlbums monitored
        JOIN Libraries library ON library.id = monitored.library_id AND library.enabled = 1
        WHERE monitored.release_group_id = album.id
      ) AS monitored
    FROM Albums album
    JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
    WHERE (album.first_release_date IS NULL) = 0
      AND album.first_release_date >= ? AND album.first_release_date < ?
      AND (length(album.first_release_date) = 10 OR instr(?, album.first_release_date) = 0)
      AND album.artist_metadata_id IN (
        SELECT followed.artist_metadata_id FROM LibraryArtists followed
        JOIN Libraries library ON library.id = followed.library_id AND library.enabled = 1
        WHERE followed.policy IN ('all', 'new')
      )
    ORDER BY album.first_release_date ${range.newestFirst ? "DESC" : "ASC"}, album.title
    LIMIT ?
  `).all(range.from, range.before, day(0), SECTION_SIZE) as FollowedRow[];
  return rows.map((row) => ({
    mbid: row.mbid,
    title: row.title,
    artistName: row.artist_name,
    artistMbid: row.artist_mbid,
    releaseDate: row.release_date,
    type: row.type,
    cover: albumCoverLocalUrl({ albumMbid: row.mbid, images: imageContainerFromImagesColumn(row.images) }),
    monitored: row.monitored === 1,
  }));
}

/**
 * MusicBrainz may know only the year or the month. An album in the current year
 * or month is then on neither list: nobody can tell whether it is out yet.
 */
export function getFollowedReleases(): FollowedReleasesContract {
  const tomorrow = day(1);
  return {
    upcoming: followedReleases({ from: tomorrow, before: "9999", newestFirst: false }),
    recent: followedReleases({ from: day(-FOLLOWED_RELEASE_DAYS), before: tomorrow, newestFirst: true }),
  };
}

/** The fields we read of a ListenBrainz release. Everything may be missing: it is their data. */
type ListenBrainzAlbum = {
  release_group_mbid?: string | null;
  release_group_name?: string | null;
  release_name?: string | null;
  release_group_primary_type?: string | null;
  release_date?: string | null;
  artist_name?: string | null;
  artist_credit_name?: string | null;
  artist_mbids?: string[] | null;
  caa_id?: number | null;
  caa_release_mbid?: string | null;
};
type ListenBrainzArtist = { artist_mbid?: string | null; artist_name?: string | null };

/** A song on one of the lists below; `cover` is an address at the Cover Art Archive. */
export interface DiscoverTrack {
  recordingMbid: string;
  title: string;
  artistName: string;
  artistMbid: string;
  albumTitle: string;
  /** 0 when ListenBrainz does not say. */
  durationMs: number;
  cover: string | null;
}

type CatalogAlbum = Omit<DiscoverAlbumContract, "monitored">;
type CatalogArtist = Omit<DiscoverArtistContract, "followed">;
type SuggestedArtist = Omit<SimilarArtistContract, "followed">;

function toTracks(rows: ListenBrainzRecording[]): DiscoverTrack[] {
  const tracks = new Map<string, DiscoverTrack>();
  const songsOf = new Map<string, number>();
  for (const row of rows) {
    const mbid = row.recording_mbid;
    const title = row.track_name;
    const artistMbid = row.artist_mbids?.[0];
    if (!mbid || !title || !artistMbid || !row.artist_name || tracks.has(mbid)) continue;
    const songs = (songsOf.get(artistMbid) ?? 0) + 1;
    if (songs > SONGS_PER_ARTIST) continue;
    songsOf.set(artistMbid, songs);
    tracks.set(mbid, {
      recordingMbid: mbid,
      title,
      artistName: row.artist_name,
      artistMbid,
      albumTitle: row.release_name || "",
      durationMs: row.length ?? 0,
      cover: row.caa_id && row.caa_release_mbid ? `https://coverartarchive.org/release/${row.caa_release_mbid}/${row.caa_id}-500.jpg` : null,
    });
    if (tracks.size === PLAYLIST_SIZE) break;
  }
  return [...tracks.values()];
}

function toCatalogAlbums(rows: ListenBrainzAlbum[]): CatalogAlbum[] {
  const albums = new Map<string, CatalogAlbum>();
  for (const row of rows) {
    const mbid = row.release_group_mbid;
    const title = row.release_group_name || row.release_name;
    const artistName = row.artist_name || row.artist_credit_name;
    if (!mbid || !title || !artistName || albums.has(mbid)) continue;
    albums.set(mbid, {
      mbid,
      title,
      artistName,
      artistMbid: row.artist_mbids?.[0] ?? null,
      releaseDate: row.release_date || null,
      type: row.release_group_primary_type || null,
      cover: row.caa_id && row.caa_release_mbid
        ? mediaCoverProxyUrl(`https://coverartarchive.org/release/${row.caa_release_mbid}/${row.caa_id}-250.jpg`)
        : null,
    });
    if (albums.size === SECTION_SIZE) break;
  }
  return [...albums.values()];
}

async function readPayload<Payload>(path: string): Promise<Payload> {
  const { payload } = await requestListenBrainz(path) as { payload?: Payload };
  if (!payload) throw new Error("the answer has no payload");
  return payload;
}

/**
 * One list, kept in memory. An old list stays on screen while a new one loads,
 * and also when ListenBrainz does not answer. A list that never loaded or
 * is empty, as before you follow anyone, is asked for each time the page is opened. With `wait` off the answer is what is there
 * now, for a list that takes too long to stand in front of.
 */
function cachedList<Item>(name: string, load: () => Promise<Item[]>, freshForMs = FRESH_FOR_MS) {
  let items: Item[] | null = null;
  let staleAt = 0;
  let loading: Promise<void> | null = null;

  const refresh = () => {
    loading ??= load()
      .then((loaded) => {
        items = loaded;
        staleAt = Date.now() + freshForMs;
      })
      .catch((error) => {
        staleAt = Date.now() + RETRY_AFTER_MS;
        console.warn(`[Discover] ListenBrainz ${name} could not be loaded:`, error instanceof Error ? error.message : error);
      })
      .finally(() => { loading = null; });
    return loading;
  };

  return async (wait = true): Promise<Item[] | null> => {
    if (!items?.length || Date.now() >= staleAt) {
      const refreshed = refresh();
      if (!items?.length && wait) await refreshed;
    }
    return items;
  };
}

const freshReleases = cachedList("fresh releases", async () => {
  const { releases = [] } = await readPayload<{ releases?: ListenBrainzAlbum[] }>(
    `/1/explore/fresh-releases/?days=${FRESH_RELEASE_DAYS}&past=true&future=false&sort=release_date`,
  );
  const albums = releases.filter((release) => release.release_group_primary_type === "Album" || release.release_group_primary_type === "EP");
  // Nobody has played most of these yet; how known the artist is does tell them apart.
  const listeners = new Map<string, number>();
  const artists = new Set(albums.flatMap((album) => album.artist_mbids?.[0] ?? []));
  for await (const counts of readListenerCounts("artist", [...artists])) {
    for (const { artist_mbid: mbid, total_user_count: count } of counts) if (mbid) listeners.set(mbid, count ?? 0);
  }
  const known = (album: ListenBrainzAlbum) => listeners.get(album.artist_mbids?.[0] ?? "") ?? 0;
  return toCatalogAlbums(albums.sort((left, right) => known(right) - known(left)));
});

const popularAlbums = cachedList("popular albums", async () => {
  const { release_groups = [] } = await readPayload<{ release_groups?: ListenBrainzAlbum[] }>(
    `/1/stats/sitewide/release-groups?range=week&count=${SECTION_SIZE}`,
  );
  return toCatalogAlbums(release_groups);
});

const popularArtists = cachedList("popular artists", async () => {
  const { artists = [] } = await readPayload<{ artists?: ListenBrainzArtist[] }>(
    `/1/stats/sitewide/artists?range=week&count=${SECTION_SIZE}`,
  );
  return artists.flatMap(({ artist_mbid: mbid, artist_name: name }): CatalogArtist[] => (mbid && name ? [{ mbid, name }] : []));
});

const followedArtists = () => db.prepare(`
  SELECT DISTINCT artist.id, artist.mbid, artist.name FROM LibraryArtists followed
  JOIN Libraries library ON library.id = followed.library_id AND library.enabled = 1
  JOIN ArtistMetadata artist ON artist.id = followed.artist_metadata_id
  WHERE followed.policy IN ('all', 'new')
`).all() as Array<{ id: number; mbid: string; name: string }>;

const similarArtists = cachedList("similar artists", async (): Promise<SuggestedArtist[]> => {
  const followed = followedArtists();
  const known = new Set(followed.map(({ mbid }) => mbid));
  const suggestions = new Map<string, { mbid: string; name: string; closeness: Map<string, number> }>();
  for (const { mbid: askedMbid, name: askedName } of weeklyOrder(followed, "similar", ({ id }) => id).slice(0, ARTISTS_ASKED_ABOUT)) {
    const similar = await readSimilarArtists(askedMbid);
    // A score counts listeners, so it only compares within one answer.
    const closest = Math.max(...similar.map(({ score }) => score ?? 0));
    for (const { artist_mbid: mbid, name, score } of similar) {
      if (!mbid || !name || !score || known.has(mbid)) continue;
      const suggestion = suggestions.get(mbid) ?? { mbid, name, closeness: new Map() };
      suggestion.closeness.set(askedName, score / closest);
      suggestions.set(mbid, suggestion);
    }
  }
  const total = ({ closeness }: { closeness: Map<string, number> }) => [...closeness.values()].reduce((sum, value) => sum + value, 0);
  return [...suggestions.values()]
    .sort((left, right) => total(right) - total(left))
    .slice(0, SECTION_SIZE)
    .map(({ mbid, name, closeness }) => ({
      mbid, name, similarTo: [...closeness].sort(([, left], [, right]) => right - left).slice(0, REASONS_SHOWN).map(([artist]) => artist),
    }));
});

const popularTracks = cachedList("popular tracks", async () => {
  // The same song can be on their list more than once, and some have no identity.
  const { recordings = [] } = await readPayload<{ recordings?: ListenBrainzRecording[] }>(
    `/1/stats/sitewide/recordings?range=week&count=${PLAYLIST_SIZE * 10}`,
  );
  return toTracks(recordings);
});

/** Songs you may like: from artists near to some of yours, never one you follow. */
const discoverWeekly = cachedList("Discover weekly", async () => {
  const followed = followedArtists();
  const seen = new Set(followed.map(({ mbid }) => mbid));
  const songs: string[] = [];
  for (const { mbid: askedMbid } of weeklyOrder(followed, "discover", ({ id }) => id).slice(0, RADIOS_ASKED)) {
    for (const { recording_mbid: mbid, similar_artist_mbid: artistMbid } of await readArtistRadio(askedMbid)) {
      if (!mbid || !artistMbid || seen.has(artistMbid)) continue;
      seen.add(artistMbid);
      songs.push(mbid);
    }
  }
  const chosen = weeklyOrder(songs, "songs", (mbid) => mbid).slice(0, PLAYLIST_SIZE);
  return toTracks(await readRecordings(chosen));
}, 7 * DAY_MS);

export const DISCOVER_PLAYLISTS = [
  { listId: "popular-this-week", title: "Popular this week", shelf: "featured", read: popularTracks },
  { listId: "discover-weekly", title: "Discover weekly", shelf: "for-you", read: discoverWeekly },
] as const;

function mbidsIn(sql: string, items: Array<{ mbid: string }>): Set<string> {
  return new Set(db.prepare(sql).pluck().all(JSON.stringify(items.map(({ mbid }) => mbid))) as string[]);
}

function withMonitored(albums: CatalogAlbum[] | null): DiscoverAlbumContract[] | null {
  if (!albums) return null;
  const monitored = mbidsIn(`
    SELECT album.mbid FROM json_each(?) wanted
    JOIN Albums album ON album.mbid = wanted.value
    JOIN LibraryAlbums library_album ON library_album.release_group_id = album.id
    JOIN Libraries library ON library.id = library_album.library_id AND library.enabled = 1
  `, albums);
  return albums.map((album) => ({ ...album, monitored: monitored.has(album.mbid) }));
}

function withFollowed<Artist extends CatalogArtist>(artists: Artist[] | null): Array<Artist & { followed: boolean }> | null {
  if (!artists) return null;
  const followed = mbidsIn(`
    SELECT artist.mbid FROM json_each(?) wanted
    JOIN ArtistMetadata artist ON artist.mbid = wanted.value
    JOIN LibraryArtists library_artist ON library_artist.artist_metadata_id = artist.id
    JOIN Libraries library ON library.id = library_artist.library_id AND library.enabled = 1
    WHERE library_artist.policy IN ('all', 'new')
  `, artists);
  return artists.map((artist) => ({ ...artist, followed: followed.has(artist.mbid) }));
}

/** What people listen to, from ListenBrainz. Reading it never adds anything to the library. */
export async function getPopularMusic(): Promise<PopularMusicContract> {
  if (!getConfigSection("metadata").enable_discovery) {
    return { enabled: false, freshReleases: null, albums: null, artists: null };
  }
  const [fresh, albums, artists] = await Promise.all([freshReleases(), popularAlbums(), popularArtists()]);
  return {
    enabled: true,
    freshReleases: withMonitored(fresh),
    albums: withMonitored(albums),
    artists: withFollowed(artists),
  };
}

/** Artists you do not follow that people play together with the ones you do. */
export async function getSimilarArtists(): Promise<SimilarArtistsContract> {
  if (!getConfigSection("metadata").enable_discovery) return { artists: [] };
  return { artists: withFollowed(await similarArtists()) };
}
