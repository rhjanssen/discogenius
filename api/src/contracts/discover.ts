import { expectArray, expectBoolean, expectNullableString, expectRecord, expectString } from "./runtime.js";

export interface DiscoverAlbumContract {
  /** MusicBrainz release group. */
  mbid: string;
  title: string;
  artistName: string;
  artistMbid: string | null;
  releaseDate: string | null;
  type: string | null;
  cover: string | null;
  monitored: boolean;
}

export interface DiscoverArtistContract {
  mbid: string;
  name: string;
  followed: boolean;
}

export interface SimilarArtistContract extends DiscoverArtistContract {
  /** Names of artists you follow that people play next to this one, the closest first. */
  similarTo: string[];
}

/** From the local catalogue: albums of the artists you follow. */
export interface FollowedReleasesContract {
  upcoming: DiscoverAlbumContract[];
  recent: DiscoverAlbumContract[];
}

/** From ListenBrainz. A section is null when it could not be loaded. */
export interface PopularMusicContract {
  enabled: boolean;
  freshReleases: DiscoverAlbumContract[] | null;
  albums: DiscoverAlbumContract[] | null;
  artists: DiscoverArtistContract[] | null;
  similarArtists: SimilarArtistContract[] | null;
}

function parseAlbums(value: unknown, label: string): DiscoverAlbumContract[] {
  return expectArray(value, label, (item, index) => {
    const name = `${label}[${index}]`;
    const row = expectRecord(item, name);
    return {
      mbid: expectString(row.mbid, `${name}.mbid`),
      title: expectString(row.title, `${name}.title`),
      artistName: expectString(row.artistName, `${name}.artistName`),
      artistMbid: expectNullableString(row.artistMbid, `${name}.artistMbid`) ?? null,
      releaseDate: expectNullableString(row.releaseDate, `${name}.releaseDate`) ?? null,
      type: expectNullableString(row.type, `${name}.type`) ?? null,
      cover: expectNullableString(row.cover, `${name}.cover`) ?? null,
      monitored: expectBoolean(row.monitored, `${name}.monitored`),
    };
  });
}

export function parseFollowedReleasesContract(value: unknown): FollowedReleasesContract {
  const record = expectRecord(value, "followed releases");
  return {
    upcoming: parseAlbums(record.upcoming, "followed.upcoming"),
    recent: parseAlbums(record.recent, "followed.recent"),
  };
}

function parseArtist(value: unknown, name: string): DiscoverArtistContract {
  const row = expectRecord(value, name);
  return {
    mbid: expectString(row.mbid, `${name}.mbid`),
    name: expectString(row.name, `${name}.name`),
    followed: expectBoolean(row.followed, `${name}.followed`),
  };
}

export function parsePopularMusicContract(value: unknown): PopularMusicContract {
  const record = expectRecord(value, "popular music");
  return {
    enabled: expectBoolean(record.enabled, "popular.enabled"),
    freshReleases: record.freshReleases === null ? null : parseAlbums(record.freshReleases, "popular.freshReleases"),
    albums: record.albums === null ? null : parseAlbums(record.albums, "popular.albums"),
    artists: record.artists === null ? null
      : expectArray(record.artists, "popular.artists", (item, index) => parseArtist(item, `popular.artists[${index}]`)),
    similarArtists: record.similarArtists === null ? null : expectArray(record.similarArtists, "popular.similarArtists", (item, index) => {
      const name = `popular.similarArtists[${index}]`;
      return {
        ...parseArtist(item, name),
        similarTo: expectArray(expectRecord(item, name).similarTo, `${name}.similarTo`, (artist, at) => expectString(artist, `${name}.similarTo[${at}]`)),
      };
    }),
  };
}
