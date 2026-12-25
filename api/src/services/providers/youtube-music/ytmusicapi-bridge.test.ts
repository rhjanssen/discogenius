import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "ytmusicapi-bridge.py");

/** An artist page previews two albums and names the page that lists all of them; singles fit on the page. */
const STUBS = `
import runpy, sys, types

class YTMusic:
    def __init__(self, auth=None): pass
    def get_artist(self, channel):
        assert channel == "UC-artist"
        return {
            "albums": {"browseId": "MPAD-artist", "params": "all-albums", "results": [{"browseId": f"album-{n}"} for n in range(2)]},
            "singles": {"browseId": None, "results": [{"browseId": "single-0"}]},
        }
    def get_artist_albums(self, channel, params, limit=100):
        if channel != "MPAD-artist": raise KeyError("musicCarouselShelfRenderer")
        return [{"browseId": f"album-{n}"} for n in range(150)][:limit]
    def get_album(self, album):
        track = lambda title, video, kind: {"title": title, "duration_seconds": 200, "videoId": video, "videoType": f"MUSIC_VIDEO_TYPE_{kind}"}
        return {"title": album, "audioPlaylistId": "OLAK-1", "tracks": [track("Hit", "clip", "OMV"), track("Album track", "song-2", "ATV"),
            track("Hit", "clip-reprise", "OMV"), track("Only a video", "itself", "OMV")]}
    def get_playlist(self, playlist, limit=100):
        assert (playlist, limit) == ("OLAK-1", None)
        song = lambda title, video: {"title": title, "duration_seconds": 200, "videoId": video, "videoType": "MUSIC_VIDEO_TYPE_ATV"}
        return {"tracks": [song("Hit", "song-1"), song("Album track", "song-2"), song("Hit", "song-3")]}

api = types.ModuleType("ytmusicapi"); api.YTMusic = YTMusic
auth = types.ModuleType("ytmusicapi.auth"); kinds = types.ModuleType("ytmusicapi.auth.types"); kinds.AuthType = object
sys.modules.update({"ytmusicapi": api, "ytmusicapi.auth": auth, "ytmusicapi.auth.types": kinds})
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

function ask<T>(operation: string, payload: Record<string, unknown>): T {
  const result = spawnSync("python3", ["-c", STUBS, BRIDGE, operation], { encoding: "utf8", input: JSON.stringify(payload) });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as T;
}

test("an artist's albums are all listed, not only the ones previewed on the artist page", () => {
  const ids = ask<Array<{ browseId: string }>>("get_artist_albums", { id: "UC-artist" }).map((album) => album.browseId);
  assert.deepEqual(ids, [...Array.from({ length: 150 }, (_, index) => `album-${index}`), "single-0"]);
});

test("an album has its songs, and not the music videos its page links to", () => {
  const { tracks } = ask<{ tracks: Array<{ videoId: string; counterpart?: { videoId: string } }> }>("get_album", { id: "MPRE-1" });
  assert.deepEqual(tracks.map((track) => [track.videoId, track.counterpart?.videoId]), [
    ["song-1", "clip"], ["song-2", undefined], ["song-3", "clip-reprise"], ["itself", "itself"],
  ]);
});
