import type { PlaylistDetailContract, PlaylistTrackContract } from "@contracts/playlists";
import type { TrackListItem } from "@/types/track-list";

export const playlistTrackId = ({ provider }: PlaylistDetailContract, track: PlaylistTrackContract) =>
  track.trackMbid ?? `${provider}:${track.position}`;

/** What the player goes through: also the tracks you do not have, since a playlist is there to discover them. */
export function playlistQueue(playlist: PlaylistDetailContract): TrackListItem[] {
  return playlist.tracks.map((track) => ({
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
    preview_provider: playlist.provider === "discogenius" ? undefined : playlist.provider,
    preview_provider_track_id: playlist.provider === "discogenius" && track.trackMbid ? undefined : track.providerTrackId,
  }));
}
