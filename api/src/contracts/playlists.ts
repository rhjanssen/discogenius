import { expectArray, expectBoolean, expectNullableString, expectNumber, expectOneOf, expectRecord, expectString } from "./runtime.js";

export const PLAYLIST_CATEGORIES = ["playlist", "mix", "favorite-tracks"] as const;
export type PlaylistCategory = typeof PLAYLIST_CATEGORIES[number];

/** What happens to music that is new on a followed playlist: nothing, the track is downloaded, or its artist is monitored too. */
export const PLAYLIST_DOWNLOAD_MODES = ["off", "tracks", "artists"] as const;
export type PlaylistDownloadMode = typeof PLAYLIST_DOWNLOAD_MODES[number];

/** `available`: in the catalogue, not wanted. `unknown`: not in the catalogue. */
export const PLAYLIST_TRACK_STATES = ["downloaded", "wanted", "available", "unknown"] as const;
export type PlaylistTrackState = typeof PLAYLIST_TRACK_STATES[number];

/** Which list of which service. Together the three name one playlist. */
export interface PlaylistKey {
  provider: string;
  category: PlaylistCategory;
  listId: string;
}

export interface PlaylistContract extends PlaylistKey {
  title: string;
  image: string | null;
  trackCount: number | null;
  followed: boolean;
}

/** Mixes from your own library; lists a service made for you; your playlists there; lists for everybody. */
export const PLAYLIST_SHELVES = ["library", "for-you", "own", "featured"] as const;
export type PlaylistShelfKind = typeof PLAYLIST_SHELVES[number];

export interface PlaylistShelfContract {
  kind: PlaylistShelfKind;
  playlists: PlaylistContract[];
}

export interface PlaylistShelvesContract {
  shelves: PlaylistShelfContract[];
  /** Names of connected services that did not answer. */
  unavailable: string[];
}

export interface PlaylistTrackContract {
  position: number;
  providerTrackId: string;
  title: string;
  artistName: string;
  /** The artist at the service; empty when the service does not say. */
  providerArtistId: string;
  /** For an unknown track: the artist, when you do follow them. */
  artistMbid: string | null;
  albumTitle: string;
  albumMbid: string | null;
  trackMbid: string | null;
  /** At our own address, also of a track that is not in the catalog. */
  cover: string | null;
  duration: number;
  state: PlaylistTrackState;
}

export interface PlaylistDetailContract extends PlaylistContract {
  providerName: string;
  syncedAt: string | null;
  syncError: string | null;
  downloadMode: PlaylistDownloadMode;
  tracks: PlaylistTrackContract[];
}

function parsePlaylist(value: unknown, label: string): PlaylistContract {
  const row = expectRecord(value, label);
  return {
    provider: expectString(row.provider, `${label}.provider`),
    category: expectOneOf(row.category, PLAYLIST_CATEGORIES, `${label}.category`),
    listId: expectString(row.listId, `${label}.listId`),
    title: expectString(row.title, `${label}.title`),
    image: expectNullableString(row.image, `${label}.image`) ?? null,
    trackCount: row.trackCount === null ? null : expectNumber(row.trackCount, `${label}.trackCount`),
    followed: expectBoolean(row.followed, `${label}.followed`),
  };
}

export function parsePlaylistsContract(value: unknown): PlaylistContract[] {
  return expectArray(value, "playlists", (item, index) => parsePlaylist(item, `playlists[${index}]`));
}

export function parsePlaylistShelvesContract(value: unknown): PlaylistShelvesContract {
  const record = expectRecord(value, "playlist shelves");
  return {
    shelves: expectArray(record.shelves, "shelves", (item, index) => {
      const label = `shelves[${index}]`;
      const row = expectRecord(item, label);
      return {
        kind: expectOneOf(row.kind, PLAYLIST_SHELVES, `${label}.kind`),
        playlists: expectArray(row.playlists, `${label}.playlists`, (entry, at) => parsePlaylist(entry, `${label}.playlists[${at}]`)),
      };
    }),
    unavailable: expectArray(record.unavailable, "unavailable", (item, index) => expectString(item, `unavailable[${index}]`)),
  };
}

export function parsePlaylistDetailContract(value: unknown): PlaylistDetailContract {
  const record = expectRecord(value, "playlist");
  return {
    ...parsePlaylist(value, "playlist"),
    providerName: expectString(record.providerName, "playlist.providerName"),
    syncedAt: expectNullableString(record.syncedAt, "playlist.syncedAt") ?? null,
    syncError: expectNullableString(record.syncError, "playlist.syncError") ?? null,
    downloadMode: expectOneOf(record.downloadMode, PLAYLIST_DOWNLOAD_MODES, "playlist.downloadMode"),
    tracks: expectArray(record.tracks, "playlist.tracks", (item, index) => {
      const label = `playlist.tracks[${index}]`;
      const row = expectRecord(item, label);
      return {
        position: expectNumber(row.position, `${label}.position`),
        providerTrackId: expectString(row.providerTrackId, `${label}.providerTrackId`),
        title: expectString(row.title, `${label}.title`),
        artistName: expectString(row.artistName, `${label}.artistName`),
        providerArtistId: expectString(row.providerArtistId, `${label}.providerArtistId`),
        artistMbid: expectNullableString(row.artistMbid, `${label}.artistMbid`) ?? null,
        albumTitle: expectString(row.albumTitle, `${label}.albumTitle`),
        albumMbid: expectNullableString(row.albumMbid, `${label}.albumMbid`) ?? null,
        trackMbid: expectNullableString(row.trackMbid, `${label}.trackMbid`) ?? null,
        cover: expectNullableString(row.cover, `${label}.cover`) ?? null,
        duration: expectNumber(row.duration, `${label}.duration`),
        state: expectOneOf(row.state, PLAYLIST_TRACK_STATES, `${label}.state`),
      };
    }),
  };
}
