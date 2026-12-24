import type { PlaylistKey } from "@contracts/playlists";

export function getPlaylistPath({ provider, category, listId }: PlaylistKey): string {
  return `/playlists/${[provider, category, listId].map(encodeURIComponent).join("/")}`;
}
