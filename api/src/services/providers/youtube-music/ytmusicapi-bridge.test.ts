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

api = types.ModuleType("ytmusicapi"); api.YTMusic = YTMusic
auth = types.ModuleType("ytmusicapi.auth"); kinds = types.ModuleType("ytmusicapi.auth.types"); kinds.AuthType = object
sys.modules.update({"ytmusicapi": api, "ytmusicapi.auth": auth, "ytmusicapi.auth.types": kinds})
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

test("an artist's albums are all listed, not only the ones previewed on the artist page", () => {
  const result = spawnSync("python3", ["-c", STUBS, BRIDGE, "get_artist_albums"], {
    encoding: "utf8",
    input: JSON.stringify({ id: "UC-artist" }),
  });
  assert.equal(result.status, 0, result.stderr);
  const ids = (JSON.parse(result.stdout) as Array<{ browseId: string }>).map((album) => album.browseId);
  assert.deepEqual(ids, [...Array.from({ length: 150 }, (_, index) => `album-${index}`), "single-0"]);
});
