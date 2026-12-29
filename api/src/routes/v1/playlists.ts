import { Router, type Request, type Response } from "express";
import { PLAYLIST_CATEGORIES, PLAYLIST_DOWNLOAD_MODES, type PlaylistDownloadMode, type PlaylistKey } from "../../contracts/playlists.js";
import { queueMediaServerPlaylistSync } from "../../services/media-servers/playlist-sync.js";
import {
  followPlaylist,
  getFollowedPlaylists,
  getPlaylist,
  getPlaylistShelves,
  queuePlaylistDownload,
  unfollowPlaylist,
} from "../../services/music/playlist-service.js";

const router = Router();

function answer(failure: string, load: (req: Request) => unknown) {
  return async (req: Request, res: Response) => {
    try {
      res.json(await load(req));
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status) return res.status(status).json({ detail: (error as Error).message });
      console.error(`[Playlists] ${failure}`, error);
      res.status(500).json({ detail: failure });
    }
  };
}

function playlistKey({ params }: Request): PlaylistKey {
  const category = PLAYLIST_CATEGORIES.find((known) => known === params.category);
  if (!category) throw Object.assign(new Error("There is no such kind of playlist."), { status: 404 });
  return { provider: String(params.provider), category, listId: String(params.listId) };
}

function downloadMode({ body }: Request): PlaylistDownloadMode | undefined {
  if (body?.downloadMode === undefined) return undefined;
  const mode = PLAYLIST_DOWNLOAD_MODES.find((known) => known === body.downloadMode);
  if (!mode) throw Object.assign(new Error(`downloadMode must be one of ${PLAYLIST_DOWNLOAD_MODES.join(", ")}.`), { status: 400 });
  return mode;
}

router.get("/", answer("Your playlists could not be loaded.", () => getFollowedPlaylists()));
router.get("/available", answer("The playlists of your services could not be loaded.", () => getPlaylistShelves()));

const ONE = "/:provider/:category/:listId";
router.get(ONE, answer("The playlist could not be loaded.", (req) => getPlaylist(playlistKey(req))));
router.put(ONE, answer("The playlist could not be read.", async (req) => {
  await followPlaylist(playlistKey(req), downloadMode(req));
  await queuePlaylistDownload(playlistKey(req));
  await queueMediaServerPlaylistSync();
  return getPlaylist(playlistKey(req));
}));
router.delete(ONE, answer("The playlist could not be removed.", async (req) => {
  await unfollowPlaylist(playlistKey(req));
  await queueMediaServerPlaylistSync();
  return { success: true };
}));

export default router;
