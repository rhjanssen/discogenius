import type { PlaylistDetailContract, PlaylistTrackContract } from "@contracts/playlists";
import type { TrackListItem } from "@/types/track-list";

export const playlistTrackId = ({ provider }: PlaylistDetailContract, track: PlaylistTrackContract) =>
  track.trackMbid ?? `${provider}:${track.position}`;

/** From your library, from the service of the playlist, or from a service that has the album. */
export const isPlayablePlaylistTrack = ({ provider }: PlaylistDetailContract, track: PlaylistTrackContract) =>
  Boolean(track.trackMbid || (provider !== "discogenius" && track.providerTrackId));

/** What the player goes through: also the tracks you do not have, since a playlist is there to discover them. */
export function playlistQueue(playlist: PlaylistDetailContract): TrackListItem[] {
  return playlist.tracks.filter((track) => isPlayablePlaylistTrack(playlist, track)).map((track) => ({
    id: playlistTrackId(playlist, track),
    title: track.title,
    duration: track.duration,
    artist_id: track.artistMbid,
    artist_name: track.artistName,
    album_id: track.albumMbid,
    album_title: track.albumTitle,
    cover_url: track.albumMbid ? `/media-cover/Albums/${track.albumMbid}/cover.jpg` : playlist.image,
    musicbrainz_track_id: track.trackMbid,
    is_downloaded: track.state === "downloaded",
    ...(playlist.provider === "discogenius" ? {} : {
      preview_provider: playlist.provider,
      preview_provider_track_id: track.providerTrackId,
    }),
  }));
}
