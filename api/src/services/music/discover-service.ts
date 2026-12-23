import { db } from "../../database.js";
import type {
  DiscoverAlbumContract,
  DiscoverArtistContract,
  FollowedReleasesContract,
  PopularMusicContract,
} from "../../contracts/discover.js";
import { getConfigSection } from "../config/config.js";
import { getDiscogeniusUserAgent } from "../config/user-agent.js";
import {
  albumCoverLocalUrl,
  imageContainerFromImagesColumn,
  mediaCoverProxyUrl,
} from "../metadata/media-cover-service.js";

const LISTENBRAINZ_API = "https://api.listenbrainz.org";
const REQUEST_TIMEOUT_MS = 10_000;
const FRESH_FOR_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 15 * 60 * 1000;
const SECTION_SIZE = 40;
const FRESH_RELEASE_DAYS = 14;
const FOLLOWED_RELEASE_DAYS = 180;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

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
  listen_count?: number | null;
};
type ListenBrainzArtist = { artist_mbid?: string | null; artist_name?: string | null };

type CatalogAlbum = Omit<DiscoverAlbumContract, "monitored">;
type CatalogArtist = Omit<DiscoverArtistContract, "followed">;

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

async function requestListenBrainz<Payload>(path: string): Promise<Payload> {
  const response = await fetch(`${LISTENBRAINZ_API}${path}`, {
    headers: { Accept: "application/json", "User-Agent": getDiscogeniusUserAgent("discover") },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.headers.get("content-type")?.includes("json")) throw new Error("the answer is a web page, not data");
  const body = await response.json() as { payload?: Payload };
  if (!body.payload) throw new Error("the answer has no payload");
  return body.payload;
}

/**
 * One list, kept in memory. An old list stays on screen while a new one loads,
 * and also when ListenBrainz does not answer. A list that never loaded is asked
 * for each time the page is opened.
 */
function cachedList<Item>(name: string, load: () => Promise<Item[]>) {
  let items: Item[] | null = null;
  let staleAt = 0;
  let loading: Promise<void> | null = null;

  const refresh = () => {
    loading ??= load()
      .then((loaded) => {
        items = loaded;
        staleAt = Date.now() + FRESH_FOR_MS;
      })
      .catch((error) => {
        staleAt = Date.now() + RETRY_AFTER_MS;
        console.warn(`[Discover] ListenBrainz ${name} could not be loaded:`, error instanceof Error ? error.message : error);
      })
      .finally(() => { loading = null; });
    return loading;
  };

  return async (): Promise<Item[] | null> => {
    if (!items || Date.now() >= staleAt) {
      const refreshed = refresh();
      if (!items) await refreshed;
    }
    return items;
  };
}

const freshReleases = cachedList("fresh releases", async () => {
  const { releases = [] } = await requestListenBrainz<{ releases?: ListenBrainzAlbum[] }>(
    `/1/explore/fresh-releases/?days=${FRESH_RELEASE_DAYS}&past=true&future=false&sort=release_date`,
  );
  const heard = (release: ListenBrainzAlbum) => release.listen_count ?? 0;
  return toCatalogAlbums(releases
    .filter((release) => release.release_group_primary_type === "Album" || release.release_group_primary_type === "EP")
    .sort((left, right) => heard(right) - heard(left)));
});

const popularAlbums = cachedList("popular albums", async () => {
  const { release_groups = [] } = await requestListenBrainz<{ release_groups?: ListenBrainzAlbum[] }>(
    `/1/stats/sitewide/release-groups?range=week&count=${SECTION_SIZE}`,
  );
  return toCatalogAlbums(release_groups);
});

const popularArtists = cachedList("popular artists", async () => {
  const { artists = [] } = await requestListenBrainz<{ artists?: ListenBrainzArtist[] }>(
    `/1/stats/sitewide/artists?range=week&count=${SECTION_SIZE}`,
  );
  return artists.flatMap(({ artist_mbid: mbid, artist_name: name }): CatalogArtist[] => (mbid && name ? [{ mbid, name }] : []));
});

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

function withFollowed(artists: CatalogArtist[] | null): DiscoverArtistContract[] | null {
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
