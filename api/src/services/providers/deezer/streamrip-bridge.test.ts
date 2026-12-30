import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "streamrip-bridge.py");

/** Stands in for the packages in the Streamrip venv. `get_downloadable` follows Streamrip 2.1's branches. */
const STUBS = `
import asyncio, json, runpy, sys, types

def module(name, **members):
    created = types.ModuleType(name)
    created.__dict__.update(members)
    sys.modules[name] = created

class DeezerError(Exception): pass
class NonStreamableError(Exception): pass
class TrackMetadata:
    def format_track_path(self, template): return template

class Response:
    def __init__(self, status): self.url, self.status_code, self.ok = "https://media.deezer.com/v1/get_url", status, status < 400

class Session:
    def mount(self, *_): pass
    def request(self, method, url): return Response(self.status)

class Gw:
    def get_track(self, item_id):
        if item_id not in TRACKS: raise DeezerError("no such track")
        return TRACKS[item_id]

class DeezerClient:
    def __init__(self):
        self.client = types.SimpleNamespace(session=Session(), gw=Gw())
    async def get_downloadable(self, item_id, quality=2, is_retry=False):
        track = self.client.gw.get_track(item_id)
        self.client.session.status = track.get("status", 200)
        self.client.session.request("POST", "https://media.deezer.com/v1/get_url")
        if "error" in track: raise DeezerError(track["error"])
        return track.get("url") or track.get("urls", {}).get(str(quality)) or self._get_encrypted_file_url(item_id, "", "")

module("requests"); module("requests.adapters", HTTPAdapter=lambda **_: None)
module("deezer"); module("deezer.errors", DeezerError=DeezerError)
module("streamrip"); module("streamrip.metadata"); module("streamrip.metadata.track", TrackMetadata=TrackMetadata)
module("streamrip.client", DeezerClient=DeezerClient); module("streamrip.exceptions", NonStreamableError=NonStreamableError)
module("streamrip.rip", rip=lambda: 0)

TRACKS = json.loads(sys.argv[2])
runpy.run_path(sys.argv[1], run_name="bridge")
async def resolve():
    try:
        return {"url": await DeezerClient().get_downloadable("1", int(sys.argv[3]))}
    except NonStreamableError as error:
        return {"skipped": str(error)}
print(json.dumps(asyncio.run(resolve())))
`;

function resolveTrack(tracks: Record<string, unknown>, quality = 2): { url?: string; skipped?: string } {
  const result = spawnSync("python3", ["-c", STUBS, BRIDGE, JSON.stringify(tracks), String(quality)], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("a Deezer track without media uses the replacement track Deezer names", () => {
  assert.deepEqual(resolveTrack({ 1: { FALLBACK: { SNG_ID: "2" } }, 2: { url: "https://cdn/2" } }), { url: "https://cdn/2" });
  assert.deepEqual(resolveTrack({ 1: { status: 403, FALLBACK: { SNG_ID: "2" } }, 2: { url: "https://cdn/2" } }), { url: "https://cdn/2" });
  assert.deepEqual(resolveTrack({ 1: { error: "token refused", FALLBACK: { SNG_ID: "2" } }, 2: { url: "https://cdn/2" } }), { url: "https://cdn/2" });
});

test("a lossy request takes 128 kbps when Deezer holds nothing better, a FLAC request does not", () => {
  const tracks = { 1: { urls: { 0: "https://cdn/128" } } };
  assert.deepEqual(resolveTrack(tracks, 1), { url: "https://cdn/128" });
  assert.match(resolveTrack(tracks, 2).skipped ?? "", /no media URL for this track/);
  assert.deepEqual(resolveTrack({ 1: { urls: { 0: "https://cdn/128", 1: "https://cdn/320" } } }, 1), { url: "https://cdn/320" });
});

test("a Deezer track without media or replacement is skipped with its own reason", () => {
  assert.match(resolveTrack({ 1: {} }).skipped ?? "", /no media URL for this track/);
  assert.match(resolveTrack({ 1: { FALLBACK: { SNG_ID: "2" } }, 2: {} }).skipped ?? "", /no media URL for this track/);
  assert.equal(resolveTrack({ 1: { error: "token refused" } }).skipped, "Deezer refused this track: token refused");
  assert.match(resolveTrack({ 1: { FALLBACK: [] } }).skipped ?? "", /no media URL for this track/);
  assert.equal(resolveTrack({}).skipped, "Deezer refused this track: no such track");
});

test("a failing Deezer media server is not reported as a missing quality", () => {
  assert.equal(resolveTrack({ 1: { status: 503 } }).skipped, "Deezer media server connection failed: HTTP 503");
});
