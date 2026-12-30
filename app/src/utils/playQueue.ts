import { isLocalAudioLibraryFile } from "@/hooks/trackPlaybackSource";
import type { TrackListItem } from "@/types/track-list";

export const isInLibrary = (track: TrackListItem) =>
  Boolean(track.is_downloaded ?? track.downloaded) || Boolean(track.files?.some(isLocalAudioLibraryFile));

/**
 * The library's tracks of a list, in its order, with what the player shows about them.
 * A track that is not in the library only plays when it is the one started, as a preview.
 */
export function buildPlayQueue(
  tracks: readonly TrackListItem[],
  startId: string,
  context: { artistName?: string | null; albumTitle?: string | null; coverUrl?: string | null } = {},
): TrackListItem[] {
  return tracks
    .filter((track) => track.id === startId || isInLibrary(track))
    .map((track) => ({
      ...track,
      artist_name: track.artist_credits?.map(({ name, join_phrase }) => name + join_phrase).join("")
        || track.artist_name || context.artistName,
      album_title: track.album?.title || track.album_title || context.albumTitle,
      cover_url: track.cover_url || track.album_cover || track.album?.cover_id || context.coverUrl,
    }));
}
