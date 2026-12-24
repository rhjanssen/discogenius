import { expectArray, expectBoolean, expectNullableString, expectNumber, expectOneOf, expectRecord, expectString } from "./runtime.js";

export const PLAYLIST_CATEGORIES = ["playlist", "mix", "favorite-tracks"] as const;
export type PlaylistCategory = typeof PLAYLIST_CATEGORIES[number];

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

export interface PlaylistShelfContract {
  provider: string;
  title: string;
  playlists: PlaylistContract[];
}

export interface PlaylistShelvesContract {
  shelves: PlaylistShelfContract[];
  /** Names of connected services that did not answer. */
  unavailable: string[];
}

export interface PlaylistTrackContract {
  position: number;
  title: string;
  artistName: string;
  /** The artist at the service; empty when the service does not say. */
  providerArtistId: string;
  artistMbid: string | null;
  albumTitle: string;
  albumMbid: string | null;
  trackMbid: string | null;
  duration: number;
  state: PlaylistTrackState;
}

export interface PlaylistDetailContract extends PlaylistContract {
  providerName: string;
  syncedAt: string | null;
  syncError: string | null;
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
        provider: expectString(row.provider, `${label}.provider`),
        title: expectString(row.title, `${label}.title`),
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
    tracks: expectArray(record.tracks, "playlist.tracks", (item, index) => {
      const label = `playlist.tracks[${index}]`;
      const row = expectRecord(item, label);
      return {
        position: expectNumber(row.position, `${label}.position`),
        title: expectString(row.title, `${label}.title`),
        artistName: expectString(row.artistName, `${label}.artistName`),
        providerArtistId: expectString(row.providerArtistId, `${label}.providerArtistId`),
        artistMbid: expectNullableString(row.artistMbid, `${label}.artistMbid`) ?? null,
        albumTitle: expectString(row.albumTitle, `${label}.albumTitle`),
        albumMbid: expectNullableString(row.albumMbid, `${label}.albumMbid`) ?? null,
        trackMbid: expectNullableString(row.trackMbid, `${label}.trackMbid`) ?? null,
        duration: expectNumber(row.duration, `${label}.duration`),
        state: expectOneOf(row.state, PLAYLIST_TRACK_STATES, `${label}.state`),
      };
    }),
  };
}
