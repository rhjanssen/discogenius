import type { PlaylistTrackContract } from "@contracts/playlists";
import { renderableArtworkUrl } from "@/utils/artwork";

/** Unique renderable track cover URLs (up to `max`), for fallback playlist art. */
export function derivePlaylistCovers(
  tracks: readonly Pick<PlaylistTrackContract, "cover">[] | null | undefined,
  max = 4,
): string[] {
  if (!tracks?.length) return [];
  const seen = new Set<string>();
  const covers: string[] = [];
  for (const track of tracks) {
    const url = renderableArtworkUrl(track.cover);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    covers.push(url);
    if (covers.length >= max) break;
  }
  return covers;
}
