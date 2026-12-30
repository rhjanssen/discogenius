import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isDeezerQuotaError } from "./deezer-api.js";
import type { StreamripRunResult } from "./streamrip-backend.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-deezer-"));
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.STREAMRIP_BIN = "rip-test";
process.env.DISCOGENIUS_DEEZER_JITTER_MAX_MS = "0";

const { DeezerProvider, deezerArtworkUrl } = await import("./deezer-provider.js");
const {
  clearDeezerCredentials,
  getDeezerCredentialsPath,
  loadDeezerCredentials,
  saveDeezerCredentials,
} = await import("./deezer-auth.js");
const {
  StreamripDeezerBackend,
  buildStreamripArgs,
  getStreamripConfigPath,
  renderStreamripConfig,
  streamripProgressForLine,
  streamripQualityCeiling,
  classifyStreamripOutput,
  redactStreamripOutput,
  runStreamripCommand,
  syncDeezerStreamripConfig,
} = await import("./streamrip-backend.js");
const { ProviderUnavailableError } = await import("../../download/provider-unavailable-error.js");
const { classifyDownloadFailure } = await import("../../download/download-failure-policy.js");

const {
  DEEZER_ALBUM_FIXTURE: album,
  DEEZER_ARTIST_FIXTURE: artist,
  DEEZER_TRACK_FIXTURE: track,
} = await import("./deezer-fixtures.js");

function fixtureFetch(input: string) {
  const url = new URL(input);
  let payload: unknown;
  if (url.pathname === "/search/artist") payload = { data: [artist] };
  else if (url.pathname === "/search/album") payload = { data: [album] };
  else if (url.pathname === "/search/track") payload = { data: [track] };
  else if (url.pathname === "/artist/1352097") payload = artist;
  else if (url.pathname === "/artist/1352097/albums") {
    payload = url.searchParams.get("index") === "1"
      ? { data: [{ ...album, id: 658386462, title: "Second" }] }
      : { data: [album], next: "https://api.deezer.com/artist/1352097/albums?limit=100&index=1" };
  } else if (url.pathname === "/album/658386461") {
    payload = {
      ...album,
      tracks: { data: [{ ...track, track_position: undefined }], next: "https://api.deezer.com/album/658386461/tracks?index=1" },
    };
  } else if (url.pathname === "/album/658386461/tracks") {
    payload = { data: [{ ...track, id: 3103033042, track_position: undefined, title_short: "Second" }] };
  } else if (url.pathname === "/track/3103033041") payload = track;
  else payload = { error: { message: `No fixture for ${url.pathname}`, code: 404 } };
  return Promise.resolve({
    ok: !(payload as { error?: unknown }).error,
    status: (payload as { error?: unknown }).error ? 404 : 200,
    json: async () => payload,
  });
}

test("Deezer maps public catalog search into provider-neutral resources", async () => {
  const provider = new DeezerProvider(fixtureFetch);
  const result = await provider.search("Bastille", { limit: 5 });
  assert.equal(result.artists[0].providerId, "1352097");
  assert.equal(result.albums[0].upc, "123456789012");
  assert.equal(result.albums[0].quality, "FLAC");
  assert.equal(result.tracks[0].title, "Eurydice");
  assert.equal(result.tracks[0].version, "Dan's Demo");
  assert.equal(result.tracks[0].isrc, "QZ8BZ2411232");
  assert.equal(result.tracks[0].explicit, false);
  assert.equal(result.albums[0].explicit, true);
  assert.deepEqual(result.videos, []);
});

test("Deezer follows artist-album and album-track pagination", async () => {
  const provider = new DeezerProvider(fixtureFetch);
  const albums = await provider.getArtistAlbums("1352097");
  assert.deepEqual(albums.map((item) => item.providerId), ["658386461", "658386462"]);
  assert.ok(albums.every((item) => item.artist.providerId === "1352097"));

  const tracks = await provider.getAlbumTracks("658386461");
  assert.deepEqual(tracks.map((item) => item.providerId), ["3103033041", "3103033042"]);
  assert.deepEqual(tracks.map((item) => item.trackNumber), [1, 2]);
  assert.ok(tracks.every((item) => item.album.providerId === "658386461"));
});

test("a signed-in Deezer names the best format it holds of each track", async () => {
  let sentHeaders = "";
  const provider = new DeezerProvider(fixtureFetch, async (input, init) => {
    sentHeaders = JSON.stringify(init?.headers);
    const method = new URL(input).searchParams.get("method");
    const results = method === "deezer.ping" ? { SESSION: "sid" }
      : method === "deezer.getUserData" ? { checkForm: "token", USER: { USER_ID: 42 } }
        : { data: JSON.parse(init!.body!).ALB_ID === "658386461" ? [
          { SNG_ID: "3103033041", FILESIZE_FLAC: "9304816", FILESIZE_MP3_320: "6076080", FILESIZE_MP3_128: "2430431" },
          { SNG_ID: "3103033042", FILESIZE_FLAC: "0", FILESIZE_MP3_320: "0", FILESIZE_MP3_128: "1811016" },
        ] : [] };
    return { ok: true, status: 200, json: async () => ({ error: [], results }) };
  });
  const qualities = async () => (await provider.getAlbumTracks("658386461")).map((item) => [item.quality, item.qualityTags]);
  const unknown = ["FLAC", ["FLAC", "MP3_320"]];
  assert.deepEqual(await qualities(), [unknown, unknown], "signed out Deezer does not tell");

  saveDeezerCredentials({ arl: "test-arl-cookie-value-1234567890" });
  try {
    assert.deepEqual(await qualities(), [["FLAC", ["FLAC"]], ["MP3_128", ["MP3_128"]]]);
    assert.deepEqual(
      [...await provider.getAlbumTrackQualities("658386461") ?? []],
      [["3103033041", "FLAC"], ["3103033042", "MP3_128"]],
    );
    saveDeezerCredentials({ arl: "another-arl-cookie-value-1234567890" });
    await qualities();
    assert.match(sentHeaders, /another-arl-cookie-value/, "a new login is used at once");
    const unreachable = new DeezerProvider(fixtureFetch, async () => { throw new Error("offline"); });
    assert.equal((await unreachable.getAlbumTracks("658386461")).length, 2, "the track list does not depend on it");
    assert.equal(await unreachable.getAlbumTrackQualities("658386461"), null);
  } finally {
    clearDeezerCredentials();
  }
});

test("a track that Deezer does not play here is unavailable, unless Deezer names a replacement", async () => {
  const provider = new DeezerProvider(async () => ({
    ok: true, status: 200,
    json: async () => ({ ...album, tracks: { data: [1, 2, 3].map((id) => ({ ...track, id, readable: id === 1 })) } }),
  }), async (input) => {
    const method = new URL(input).searchParams.get("method");
    const results = method === "deezer.ping" ? { SESSION: "sid" }
      : method === "deezer.getUserData" ? { checkForm: "token", USER: { USER_ID: 42 } }
        : { data: [{ SNG_ID: "1", FALLBACK: [] }, { SNG_ID: "2", FALLBACK: { SNG_ID: "20" } }, { SNG_ID: "3" }] };
    return { ok: true, status: 200, json: async () => ({ error: [], results }) };
  });
  const playable = async () => (await provider.getAlbumTracks("658386461")).map((item) => item.playable);
  assert.deepEqual(await playable(), [undefined, undefined, undefined], "signed out Deezer names no replacements");
  saveDeezerCredentials({ arl: "replacement-arl-cookie-value-1234567890" });
  try {
    assert.deepEqual(await playable(), [undefined, undefined, false]);
  } finally {
    clearDeezerCredentials();
  }
});

test("Deezer looks albums up by barcode, and does not believe another album than the one asked for", async () => {
  const answers: Record<string, unknown> = {
    "/album/upc:012345678905": { ...album, upc: "12345678905" },
    "/album/upc:602445489220": { ...album, id: 186830, upc: "803680452929" },
    "/album/upc:886448084877": { error: { type: "DataException", message: "no data", code: 800 } },
  };
  const provider = new DeezerProvider(async (input: string) => ({
    ok: true, status: 200, json: async () => answers[decodeURIComponent(new URL(input).pathname)],
  }));
  const albums = await provider.getAlbumsByBarcode(["886448084877", "602445489220", "012345678905"]);
  assert.deepEqual(albums.map(({ providerId }) => providerId), ["658386461"]);

  const busy = new DeezerProvider(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await assert.rejects(busy.getAlbumsByBarcode(["012345678905"]));
});

test("Deezer exposes public preview, artwork and URL round trips", async () => {
  const provider = new DeezerProvider(fixtureFetch);
  assert.deepEqual(await provider.getPlaybackInfo("3103033041"), {
    type: "bts",
    url: "https://preview.test/track.mp3",
  });
  assert.equal(await provider.getArtworkUrl({ entityType: "album", providerId: "658386461" }), "https://images.test/album.jpg");
  assert.deepEqual(provider.parseMediaUrl("https://www.deezer.com/nl/track/3103033041?utm=x"), {
    type: "track",
    providerId: "3103033041",
  });
  assert.equal(provider.getMediaUrl("album", "658386461"), "https://www.deezer.com/album/658386461");
});

test("Deezer origin artwork uses the largest advertised CDN tier", async () => {
  const provider = new DeezerProvider(fixtureFetch);
  const source = "https://e-cdns-images.dzcdn.net/images/cover/hash/250x250-000000-80-0-0.jpg";
  assert.equal(
    deezerArtworkUrl(source, "origin"),
    "https://e-cdns-images.dzcdn.net/images/cover/hash/1000x1000-000000-80-0-0.jpg",
  );
  assert.equal(
    await provider.getArtworkUrl({ entityType: "album", imageId: source, size: "origin" }),
    "https://e-cdns-images.dzcdn.net/images/cover/hash/1000x1000-000000-80-0-0.jpg",
  );
});

test("Deezer manifest distinguishes public catalog access from ARL download auth", async () => {
  const provider = new DeezerProvider(fixtureFetch);
  const status = await provider.getAuthStatus();
  assert.equal(status.remoteCatalogAvailable, true);
  assert.equal(provider.capabilities.losslessStereo, true);
  assert.equal(provider.capabilities.spatialAudio, false);
  assert.equal(provider.manifest.downloadBackends[0].id, "streamrip-deezer");
});

test("Deezer credentials stay in the provider root and render a deterministic Streamrip config", () => {
  const arl = "a".repeat(192);
  saveDeezerCredentials({ arl });
  assert.equal(loadDeezerCredentials()?.arl, arl);
  const rendered = renderStreamripConfig(arl);
  assert.match(rendered, /folder_format = "\{id\}"/u);
  assert.match(rendered, /track_format = "\{id\}"/u);
  assert.match(rendered, /use_deezloader = false/u);
  assert.match(rendered, new RegExp(`arl = "${arl}"`, "u"));
});

test("Deezer logout removes every persisted ARL copy without touching other provider files", () => {
  const arl = "logout-secret-".repeat(16);
  saveDeezerCredentials({ arl });
  const authPath = getDeezerCredentialsPath();
  const streamripPath = syncDeezerStreamripConfig();
  assert.equal(streamripPath, getStreamripConfigPath());

  const abandonedTemporary = `${authPath}.tmp`;
  fs.writeFileSync(abandonedTemporary, JSON.stringify({ arl }));
  const otherProviderFile = path.join(tempDir, "providers", "spotify", "auth.json");
  fs.mkdirSync(path.dirname(otherProviderFile), { recursive: true });
  fs.writeFileSync(otherProviderFile, "spotify-credential");

  assert.match(fs.readFileSync(authPath, "utf8"), new RegExp(arl, "u"));
  assert.match(fs.readFileSync(streamripPath!, "utf8"), new RegExp(arl, "u"));
  clearDeezerCredentials();

  assert.equal(fs.existsSync(authPath), false);
  assert.equal(fs.existsSync(abandonedTemporary), false);
  assert.equal(fs.existsSync(streamripPath!), false);
  assert.equal(fs.readFileSync(otherProviderFile, "utf8"), "spotify-credential");
});

test("Streamrip arguments select resource, output root and account quality without prompts", () => {
  const args = buildStreamripArgs({
    provider: "deezer",
    entityType: "album",
    providerId: "658386461",
    downloadPath: path.join(tempDir, "job"),
    quality: "LOSSLESS",
  });
  assert.ok(args.includes("--no-progress"));
  assert.ok(args.includes("--no-db"));
  assert.ok(args.includes("2"));
  assert.equal(args.at(-1), "https://www.deezer.com/album/658386461");
});

test("Deezer presets map to Streamrip ceilings without claiming actual output quality", () => {
  assert.equal(streamripQualityCeiling("LOW", "max"), "0");
  assert.equal(streamripQualityCeiling("NORMAL", "max"), "1");
  assert.equal(streamripQualityCeiling("HIGH", "max"), "2");
  assert.equal(streamripQualityCeiling("MAX", "max"), "2");
});

test("Deezer Streamrip Settings ceiling wins over a lossless catalog tag", () => {
  assert.equal(streamripQualityCeiling("LOSSLESS", "low"), "0");
  assert.equal(streamripQualityCeiling("LOSSLESS", "normal"), "1");
  assert.equal(streamripQualityCeiling("LOSSLESS", "high"), "2");
  assert.equal(streamripQualityCeiling("LOW", "max"), "0");
  const args = buildStreamripArgs({
    provider: "deezer",
    entityType: "track",
    providerId: "3103033041",
    downloadPath: path.join(tempDir, "ceiling-job"),
    quality: "LOSSLESS",
  });
  // Tests default Settings to max, so a LOSSLESS offer still requests FLAC.
  assert.equal(args[args.indexOf("--quality") + 1], "2");
});

test("Streamrip progress recognizes download, completion and error output", () => {
  assert.equal(streamripProgressForLine("Downloading Test")?.trackStatus, "downloading");
  assert.equal(streamripProgressForLine("Downloaded Test")?.trackStatus, "completed");
  assert.equal(streamripProgressForLine("ERROR unavailable")?.trackStatus, "error");
});

test("isDeezerQuotaError detects Deezer's quota/rate-limit responses", () => {
  assert.equal(isDeezerQuotaError({ error: { code: 4, message: "Quota limit exceeded" } }, 200), true);
  assert.equal(isDeezerQuotaError({ error: { message: "Quota limit exceeded" } }, 200), true);
  assert.equal(isDeezerQuotaError(undefined, 429), true);
  // Unrelated errors are not treated as quota (so they are not retried).
  assert.equal(isDeezerQuotaError({ error: { code: 800, message: "no data" } }, 404), false);
  assert.equal(isDeezerQuotaError(undefined, 200), false);
});

test("Streamrip backend rejects empty success and completes only after a media file exists", async () => {
  const arl = "b".repeat(192);
  saveDeezerCredentials({ arl });
  const downloadPath = path.join(tempDir, "successful-job");
  const progress: number[] = [];
  const backend = new StreamripDeezerBackend(async (_command, args, options) => {
    assert.equal(args.at(-1), "https://www.deezer.com/track/3103033041");
    options.onLine("Downloading Eurydice");
    fs.mkdirSync(downloadPath, { recursive: true });
    fs.writeFileSync(path.join(downloadPath, "3103033041.flac"), "fixture");
    return {
      exitCode: 0,
      outputTail: "Downloaded Eurydice",
      classifiedErrors: [],
      producedFiles: [path.join(downloadPath, "3103033041.flac")],
    };
  });
  await backend.download({
    provider: "deezer",
    entityType: "track",
    providerId: "3103033041",
    downloadPath,
  }, { onProgress: (update) => progress.push(update.progress ?? -1) });
  assert.equal(progress.at(-1), 100);

  const emptyPath = path.join(tempDir, "empty-job");
  const emptyBackend = new StreamripDeezerBackend(async () => ({
    exitCode: 0,
    outputTail: "",
    classifiedErrors: [],
    producedFiles: [],
  }));
  await assert.rejects(
    emptyBackend.download({ provider: "deezer", entityType: "album", providerId: "658386461", downloadPath: emptyPath }, { onProgress: () => undefined }),
    /produced no Deezer media files/u,
  );
});

test("Streamrip classifies its unsupported track-id template as configuration", () => {
  const errors = classifyStreamripOutput("ERROR Error processing media item: 'id'");
  assert.equal(errors[0]?.kind, "configuration");
  assert.equal(errors[0]?.permanent, true);
});

test("Streamrip distinguishes DNS failure from unavailable tracks and missing quality", () => {
  const dns = classifyStreamripOutput("ERROR Persistent error downloading track: [Domain name not found]");
  assert.equal(dns[0]?.kind, "transient");
  assert.equal(dns[0]?.permanent, false);
  const quality = classifyStreamripOutput("ERROR Deezer requested quality unavailable: no media URL for this track; legacy 128 kbps fallback disabled.");
  assert.equal(quality[0]?.kind, "quality");
  assert.equal(quality[0]?.permanent, true);
  assert.equal(classifyStreamripOutput("ERROR track no longer available")[0]?.kind, "unavailable");
  const pool = classifyStreamripOutput(
    "ERROR Track 3135553 not available for stream on deezer: Connection pool is full",
  );
  assert.equal(pool[0]?.kind, "transient");
  assert.equal(pool[0]?.permanent, false);
});

test("Streamrip exit zero still surfaces authentication and quality failures", async () => {
  saveDeezerCredentials({ arl: "c".repeat(192) });
  const request = {
    provider: "deezer",
    entityType: "track" as const,
    providerId: "1",
    downloadPath: path.join(tempDir, "classified"),
  };
  for (const outputTail of [
    "ERROR Invalid ARL: reconnect Deezer",
    "ERROR WrongLicense quality not available",
  ]) {
    const classifiedErrors = classifyStreamripOutput(outputTail);
    const backend = new StreamripDeezerBackend(async (): Promise<StreamripRunResult> => ({
      exitCode: 0,
      outputTail,
      classifiedErrors,
      producedFiles: [],
    }));
    await assert.rejects(backend.download(request, { onProgress: () => undefined }));
    assert.equal(classifiedErrors[0]?.permanent, true);
  }
});

test("Streamrip keeps partial album output and reports mixed file formats", async () => {
  saveDeezerCredentials({ arl: "d".repeat(192) });
  const downloadPath = path.join(tempDir, "partial");
  fs.mkdirSync(downloadPath, { recursive: true });
  const flac = path.join(downloadPath, "1.flac");
  const mp3 = path.join(downloadPath, "2.mp3");
  fs.writeFileSync(flac, "fixture");
  fs.writeFileSync(mp3, "fixture");
  const progress: string[] = [];
  const backend = new StreamripDeezerBackend(async () => ({
    exitCode: 0,
    outputTail: "Downloaded 1\nERROR track 3 unavailable",
    classifiedErrors: classifyStreamripOutput("ERROR track 3 unavailable"),
    producedFiles: [flac, mp3],
  }));
  await backend.download({
    provider: "deezer",
    entityType: "album",
    providerId: "album",
    downloadPath,
  }, {
    onProgress: (update) => progress.push(update.statusMessage || ""),
  });
  assert.ok(progress.some((message) => /skipped items/u.test(message)));
});

// Streamrip 2.1 output as rich prints it without a TTY (80 columns).
const DELISTED_ALBUM_TRACEBACK = `
╭───────────────────── Traceback (most recent call last) ──────────────────────╮
│ /opt/streamrip-venv/lib/python3.13/site-packages/deezer/api.py:54 in         │
│ api_call                                                                     │
│                                                                              │
│ ❱ 54 │   │   │   │   if result_json['error']['code'] == 800: raise DataExcep │
╰──────────────────────────────────────────────────────────────────────────────╯
DataException: DataException: album/113031 no data`;
const NO_DOWNLOADABLE_DATA = `
[03:12:44] ERROR    Error getting downloadable data for          track.py:153
                    track 1 [323121]: The requested track is
                    not available. This may be due to your
                    country/location.
[03:12:45] ERROR    Error getting downloadable data for          track.py:153
                    track 2 [323122]: The requested track is
                    not available. This may be due to your
                    country/location.`;
const NO_MEDIA_URL = `
[03:12:44] ERROR    Error getting downloadable data for          track.py:153
                    track 1 [112718]: Deezer requested quality
                    unavailable: no media URL for this track;
                    legacy 128 kbps fallback disabled.`;

function deezerRunner(exitCode: number, outputTail: string, calls: { count: number }) {
  return async (): Promise<StreamripRunResult> => {
    calls.count += 1;
    return { exitCode, outputTail, classifiedErrors: classifyStreamripOutput(outputTail), producedFiles: [] };
  };
}

test("Deezer content it will not deliver ends as an unavailable offer, not a retryable failure", async () => {
  saveDeezerCredentials({ arl: "e".repeat(192) });
  for (const [exitCode, outputTail, providerId] of [
    [1, DELISTED_ALBUM_TRACEBACK, "113031"],
    [0, NO_DOWNLOADABLE_DATA, "323120"],
    [0, NO_MEDIA_URL, "112717"],
  ] as const) {
    const calls = { count: 0 };
    const backend = new StreamripDeezerBackend(deezerRunner(exitCode, outputTail, calls));
    const error = await backend.download({
      provider: "deezer",
      entityType: "album",
      providerId,
      downloadPath: path.join(tempDir, `unavailable-${providerId}`),
    }, { onProgress: () => undefined }).then(() => null, (failure: unknown) => failure);
    assert.ok(error instanceof ProviderUnavailableError, `album ${providerId}: ${String(error)}`);
    assert.equal(error.provider, "deezer");
    assert.equal(error.entityType, "album");
    assert.equal(error.providerId, providerId);
    assert.equal(classifyDownloadFailure(error), "permanent");
  }
});

// Live #41462 (Regional at Best): the bridge's own NonStreamableError escaped
// as a traceback whose source excerpt mentions "e-cdns-proxy hosts".
const NON_STREAMABLE_TRACEBACK = `
╭───────────────────── Traceback (most recent call last) ──────────────────────╮
│ /app/api/src/services/providers/deezer/streamrip-bridge.py:40 in             │
│ _reject_legacy_low_quality_fallback                                          │
│                                                                              │
│   37 │   # format. Its legacy fallback forces MP3_128 even for a FLAC request, │
│   38 │   # uses retired e-cdns-proxy hosts. Preserve the acquisition quality │
│ ❱ 40 │   raise NonStreamableError(                                          │
╰──────────────────────────────────────────────────────────────────────────────╯
_NoMediaUrl: Deezer requested quality unavailable: no media URL for this track; legacy 128 kbps fallback disabled.`;

const REGION_BLOCK_TRACEBACK = `
╭───────────────────── Traceback (most recent call last) ──────────────────────╮
│ ❱ 187 │   │   │   raise NonStreamableError(                                  │
╰──────────────────────────────────────────────────────────────────────────────╯
NonStreamableError: The requested track is not available. This may be due to your country/location.`;

test("a single track that Deezer refuses ends as unavailable, whatever the reason", async () => {
  assert.deepEqual(
    classifyStreamripOutput(NON_STREAMABLE_TRACEBACK).map((error) => error.kind),
    ["quality"],
  );
  saveDeezerCredentials({ arl: "h".repeat(192) });
  for (const [outputTail, quality, availability] of [
    [NON_STREAMABLE_TRACEBACK, "FLAC", "other_quality"],
    [NON_STREAMABLE_TRACEBACK, "MP3_320", "unavailable"],
    [REGION_BLOCK_TRACEBACK, "FLAC", "unavailable"],
  ] as const) {
    const backend = new StreamripDeezerBackend(deezerRunner(1, outputTail, { count: 0 }));
    const error = await backend.download({
      provider: "deezer",
      quality,
      entityType: "track",
      providerId: "41462",
      downloadPath: path.join(tempDir, "non-streamable"),
    }, { onProgress: () => undefined }).then(() => null, (failure: unknown) => failure);
    assert.ok(error instanceof ProviderUnavailableError, String(error));
    assert.equal(error.entityType, "track");
    assert.equal(error.availability, availability);
  }
});

test("a track whose album Deezer no longer knows is kept", async () => {
  saveDeezerCredentials({ arl: "k".repeat(192) });
  const outputTail = "[17:58:54] ERROR    Error fetching album of track 539583: DataException: album/71528 no data    deezer.py:82";
  const track = (producedFiles: string[]) => new StreamripDeezerBackend(async () => ({
    exitCode: 0, outputTail, classifiedErrors: classifyStreamripOutput(outputTail), producedFiles,
  })).download({
    provider: "deezer", entityType: "track", providerId: "539583", downloadPath: path.join(tempDir, "album-gone"),
  }, { onProgress: () => undefined });
  await track(["539583.flac"]);
  await assert.rejects(track([]), ProviderUnavailableError);
});

test("a crash after a file was written still fails the track", async () => {
  saveDeezerCredentials({ arl: "i".repeat(192) });
  const downloadPath = path.join(tempDir, "crashed-track");
  fs.mkdirSync(downloadPath, { recursive: true });
  const written = path.join(downloadPath, "7.flac");
  fs.writeFileSync(written, "fixture");
  const outputTail = "╭── Traceback (most recent call last) ──╮\n│ ❱ 12 │ tag(file) │\n╰───────────╯\nTypeError: 'NoneType' object is not subscriptable";
  const backend = new StreamripDeezerBackend(async () => ({
    exitCode: 1,
    outputTail,
    classifiedErrors: classifyStreamripOutput(outputTail),
    producedFiles: [written],
  }));
  await assert.rejects(
    backend.download({ provider: "deezer", entityType: "track", providerId: "7", downloadPath }, { onProgress: () => undefined }),
    /item failure: unknown: TypeError/u,
  );
});

test("Deezer account limits and transport failures are not offer unavailability", async () => {
  saveDeezerCredentials({ arl: "f".repeat(192) });
  for (const outputTail of [
    "ERROR Error getting downloadable data for track 1 [1]: The requested quality is not available with your subscription. Deezer HiFi is required for quality 2.",
    "ERROR Error getting downloadable data for track 1 [1]: no media URL for this track\nERROR Track 2 not available for stream on deezer: Connection pool is full",
  ]) {
    const backend = new StreamripDeezerBackend(deezerRunner(0, outputTail, { count: 0 }));
    const error = await backend.download({
      provider: "deezer",
      entityType: "album",
      providerId: "1",
      downloadPath: path.join(tempDir, "not-unavailable"),
    }, { onProgress: () => undefined }).then(() => null, (failure: unknown) => failure);
    assert.ok(error instanceof Error);
    assert.equal(error instanceof ProviderUnavailableError, false, outputTail);
  }
});

test("a Deezer API traceback fails with its exception, not the traceback frame", async () => {
  saveDeezerCredentials({ arl: "g".repeat(192) });
  const outputTail = `
╭───────────────────── Traceback (most recent call last) ──────────────────────╮
│ /opt/streamrip-venv/lib/python3.13/site-packages/deezer/api.py:56 in         │
│ api_call                                                                     │
│                                                                              │
│ ❱ 56 │   │   │   raise APIError(json.dumps(result_json['error']))            │
╰──────────────────────────────────────────────────────────────────────────────╯
APIError: {"type": "Exception", "message": "Quota limit exceeded", "code": 4}`;
  const backend = new StreamripDeezerBackend(deezerRunner(1, outputTail, { count: 0 }));
  await assert.rejects(
    backend.download({
      provider: "deezer",
      entityType: "album",
      providerId: "2",
      downloadPath: path.join(tempDir, "api-error"),
    }, { onProgress: () => undefined }),
    { message: 'Streamrip exited with 1: APIError: {"type": "Exception", "message": "Quota limit exceeded", "code": 4}' },
  );
});

test("Streamrip runner keeps a long rich log record on one line", async () => {
  const result = await runStreamripCommand(
    process.execPath,
    ["-e", "process.stdout.write(String(process.env.COLUMNS))"],
    { cwd: tempDir, onLine: () => undefined },
  );
  assert.ok(Number(result.outputTail) >= 200, `COLUMNS=${result.outputTail}`);
});

test("Streamrip redacts ARL and token-shaped secrets from diagnostics", () => {
  const secret = "secret".repeat(32);
  const redacted = redactStreamripOutput(`ERROR arl=${secret} token: ${secret}`);
  assert.equal(redacted.includes(secret), false);
  assert.match(redacted, /\[redacted\]/u);
});

test("Streamrip runner retains an unterminated output tail on exit zero", async () => {
  const secret = "z".repeat(96);
  const result = await runStreamripCommand(
    process.execPath,
    ["-e", `process.stdout.write("ERROR Invalid ARL token=${secret}")`],
    { cwd: tempDir, onLine: () => undefined },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputTail.includes(secret), false);
  assert.equal(result.classifiedErrors[0]?.kind, "authentication");
});

test("Streamrip runner stops a child only after it goes quiet", async () => {
  const cwd = path.join(tempDir, "inactivity");
  fs.mkdirSync(cwd, { recursive: true });
  const counts: number[] = [];
  const result = await runStreamripCommand(
    process.execPath,
    ["-e", `let n = 0; const t = setInterval(() => {
      if (n === 8) { clearInterval(t); return; }
      require("fs").writeFileSync(String(n++) + ".flac", "audio");
    }, 100)`],
    { cwd, inactivityMs: 600, onLine: () => undefined, onFiles: (count) => counts.push(count) },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.producedFiles.length, 8);
  assert.ok(counts.length > 0);
  await assert.rejects(runStreamripCommand(
    process.execPath,
    ["-e", "setInterval(() => undefined, 1000)"],
    { cwd, inactivityMs: 100, onLine: () => undefined },
  ), /no progress/u);
});

test("a Deezer album whose downloader crashed halfway is not a finished download", async () => {
  saveDeezerCredentials({ arl: "f".repeat(192) });
  const downloadPath = path.join(tempDir, "crashed-album");
  const backend = new StreamripDeezerBackend(async () => ({
    exitCode: 1,
    outputTail: "OSError: [Errno 104] Connection reset by peer",
    classifiedErrors: [],
    producedFiles: [path.join(downloadPath, "01.flac")],
  }));
  await assert.rejects(
    backend.download({ provider: "deezer", entityType: "album", providerId: "9", downloadPath }, { onProgress: () => undefined }),
    /Connection reset by peer/u,
  );
});

test("cancelling during the pause before a Deezer download starts nothing", async () => {
  saveDeezerCredentials({ arl: "f".repeat(192) });
  const jitter = process.env.DISCOGENIUS_DEEZER_JITTER_MAX_MS;
  process.env.DISCOGENIUS_DEEZER_JITTER_MAX_MS = "2000";
  let started = false;
  const backend = new StreamripDeezerBackend(async () => {
    started = true;
    return { exitCode: 0, outputTail: "", classifiedErrors: [], producedFiles: ["x.flac"] };
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  try {
    await assert.rejects(backend.download(
      { provider: "deezer", entityType: "track", providerId: "9", downloadPath: path.join(tempDir, "cancelled") },
      { signal: controller.signal, onProgress: () => undefined },
    ), { name: "AbortError" });
    assert.equal(started, false);
  } finally {
    if (jitter === undefined) delete process.env.DISCOGENIUS_DEEZER_JITTER_MAX_MS;
    else process.env.DISCOGENIUS_DEEZER_JITTER_MAX_MS = jitter;
  }
});

test("Streamrip runner terminates a cancelled child", async () => {
  const controller = new AbortController();
  const pending = runStreamripCommand(
    process.execPath,
    ["-e", "setInterval(() => undefined, 1000)"],
    { cwd: tempDir, signal: controller.signal, onLine: () => undefined },
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /cancelled/u);
});
