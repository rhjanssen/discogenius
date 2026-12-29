import "./setup-test-env.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FetchLike } from "./apple-music-api.js";
import { validateAppleMusicCredentials } from "./apple-music-api.js";
import type { AppleMusicAuthToken } from "./apple-music-auth.js";
import {
  APPLE_MUSIC_DOWNLOADER_CONFIG,
  buildAppleMusicApiHeaders,
  loadStoredAppleMusicToken,
  reconcileWrapperLoginStatus,
  resolveAppleWrapperHost,
  syncTokenToDownloader,
} from "./apple-music-auth.js";
import {
  getAppleAlbum,
  getAppleAlbumsByBarcode,
  getAppleAlbumTracks,
  getAppleArtist,
  getAppleArtistAlbums,
  getAppleTrack,
  getAppleVideo,
  renderAppleArtwork,
  searchApple,
} from "./apple-music-catalog.js";
import {
  appleAudioQualityArgs,
  AppleMusicBackend,
  describeAppleDownloaderFailure,
  describeAppleDownloaderMissingPrerequisites,
  getAppleMusicDownloaderCapabilitySnapshot,
  getAppleMusicDownloaderBinary,
  isAppleUnavailableTrackError,
  parseAppleDownloaderProgressLine,
  recordUnavailableAppleTrack,
  resolveAppleAlbumTrackIds,
  waitForAppleMusicDownloaderReadiness,
} from "./apple-music-backend.js";
import { classifyDownloadFailure } from "../../download/download-failure-policy.js";
import { ProviderUnavailableError } from "../../download/provider-unavailable-error.js";
import { ProviderRequestState } from "../provider-request-state.js";
import { ProviderAuthError } from "../provider-auth-error.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ARTIST_ALBUMS_RESPONSE, fixtureFor } from "./apple-music-fixtures.js";
import {
  getAppleArtistsForImportSource,
  getAppleTracksForImportSource,
  getAppleImportSources,
  shortImportListSubtitle,
} from "./apple-music-library.js";
import { appleMusicQualityMapping } from "./apple-music-quality.js";

const readyDownloader = {
  authenticated: true, downloaderBinary: "apple-music-dl", downloaderBinaryAvailable: true,
  mp4BoxAvailable: true, mp4DecryptAvailable: true, wrapperDecryptPortOpen: true,
  wrapperM3u8PortOpen: true, downloaderConfigExists: true, downloaderWorkingDirectory: "/test",
};

test("Apple acquisition waits through wrapper startup before accepting readiness", async () => {
  let calls = 0;
  const snapshot = await waitForAppleMusicDownloaderReadiness(async () => {
    calls++;
    return calls < 3 ? { ...readyDownloader, wrapperDecryptPortOpen: false, wrapperM3u8PortOpen: false } : readyDownloader;
  }, { timeoutMs: 1000, pollMs: 1 });
  assert.equal(calls, 3);
  assert.equal(snapshot.wrapperDecryptPortOpen, true);
  assert.equal(snapshot.wrapperM3u8PortOpen, true);
});

test("Apple readiness does not wait for absent tooling and bounds unavailable wrapper waits", async () => {
  let calls = 0;
  const tooling = { ...readyDownloader, downloaderBinaryAvailable: false, wrapperDecryptPortOpen: false };
  assert.equal(await waitForAppleMusicDownloaderReadiness(async () => { calls++; return tooling; }), tooling);
  assert.equal(calls, 1);
  const unavailable = { ...readyDownloader, wrapperDecryptPortOpen: false };
  assert.equal(await waitForAppleMusicDownloaderReadiness(async () => unavailable, { timeoutMs: 0 }), unavailable);
});

test("Apple wrapper readiness waits can be cancelled", async () => {
  const controller = new AbortController();
  const pending = waitForAppleMusicDownloaderReadiness(async () => ({ ...readyDownloader, wrapperDecryptPortOpen: false }), { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("describeAppleDownloaderFailure maps decryption/session errors to a re-auth instruction", () => {
  const eof = describeAppleDownloaderFailure(1, "Error reading response from device: EOF");
  assert.match(eof, /Re-authenticate Apple Music/i);
  assert.match(eof, /2FA/);
  assert.doesNotMatch(eof, /force-recreate/);
  assert.match(eof, /playback-limit/);
  // The raw downloader detail is preserved for debugging.
  assert.match(eof, /reading response from device/i);

  assert.match(describeAppleDownloaderFailure(1, "CKC error"), /Re-authenticate Apple Music/i);
  assert.match(describeAppleDownloaderFailure(1, "sign-in required"), /Re-authenticate Apple Music/i);
  assert.match(describeAppleDownloaderFailure(1, "Decrypt failed: exit status 1"), /Re-authenticate Apple Music/i);
  assert.match(describeAppleDownloaderFailure(null, "Decrypting... Failed to run v2: decrypt…"), /Re-authenticate Apple Music/i);
  assert.match(describeAppleDownloaderFailure(null, "Failed to run v2: decrypt"), /Re-authenticate Apple Music/i);
});

test("describeAppleDownloaderFailure leaves unrelated errors as the raw exit message", () => {
  const other = describeAppleDownloaderFailure(1, "track not available in storefront");
  assert.match(other, /exited with code 1/);
  assert.doesNotMatch(other, /Re-authenticate/i);
});

const TEST_TOKEN: AppleMusicAuthToken = {
  developer_token: "dev-token",
  media_user_token: "user-token",
  storefront: "us",
};

const fixtureFetch: FetchLike = async (url) => ({
  ok: true,
  status: 200,
  async json() {
    return fixtureFor(url);
  },
});

function opts() {
  return { fetchImpl: fixtureFetch, token: TEST_TOKEN };
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf-8").toString("base64url");
}

test("maps Apple artist into ProviderArtist with rendered artwork", async () => {
  const artist = await getAppleArtist("1419227", opts());
  assert.equal(artist.providerId, "1419227");
  assert.equal(artist.name, "Bastille");
  assert.ok(artist.picture && !artist.picture.includes("{w}"), "artwork template should be rendered");
  assert.match(artist.picture!, /3000x3000/);
});

test("maps Apple album with UPC, explicit flag and neutral-classifiable quality tags", async () => {
  const album = await getAppleAlbum("1440904699", opts());
  assert.equal(album.providerId, "1440904699");
  assert.equal(album.title, "Bad Blood");
  assert.equal(album.upc, "00602537312733");
  assert.equal(album.explicit, true);
  assert.equal(album.trackCount, 13);
  assert.deepEqual(album.qualityTags, ["lossless", "lossy-stereo"]);
  assert.equal(album.videoCover, "https://mzstatic.com/editorialvideo/motion-detail-square.m3u8");
});

test("extractAppleEditorialVideoUrl prefers motionDetailSquare over fallback", async () => {
  const { extractAppleEditorialVideoUrl } = await import("./apple-music-catalog.js");
  assert.equal(
    extractAppleEditorialVideoUrl({
      editorialVideo: {
        motionDetailSquare: { video: "https://example/square.m3u8" },
        motionSquareVideo1x1: { video: "https://example/fallback.m3u8" },
      },
    }),
    "https://example/square.m3u8",
  );
  assert.equal(
    extractAppleEditorialVideoUrl({
      editorialVideo: {
        motionSquareVideo1x1: { video: "https://example/fallback.m3u8" },
      },
    }),
    "https://example/fallback.m3u8",
  );
  assert.equal(extractAppleEditorialVideoUrl({}), null);
});

test("Apple getArtworkUrl returns editorial video URL for albumVideoCover", async () => {
  const { appleMusicStreamingProvider } = await import("./apple-music-provider.js");
  const originalApiOptions = (appleMusicStreamingProvider as any).apiOptions.bind(appleMusicStreamingProvider);
  (appleMusicStreamingProvider as any).apiOptions = () => opts();
  try {
    const url = await appleMusicStreamingProvider.getArtworkUrl({
      entityType: "albumVideoCover",
      imageId: "https://already-a-url.example/motion.m3u8",
    });
    assert.equal(url, "https://already-a-url.example/motion.m3u8");

    const fromAlbum = await appleMusicStreamingProvider.getArtworkUrl({
      entityType: "albumVideoCover",
      providerId: "1440904699",
    });
    assert.equal(fromAlbum, "https://mzstatic.com/editorialvideo/motion-detail-square.m3u8");
  } finally {
    (appleMusicStreamingProvider as any).apiOptions = originalApiOptions;
  }
});

test("Apple getArtworkUrl uses advertised origin dimensions", async () => {
  const { appleMusicStreamingProvider } = await import("./apple-music-provider.js");
  const originalApiOptions = (appleMusicStreamingProvider as any).apiOptions.bind(appleMusicStreamingProvider);
  (appleMusicStreamingProvider as any).apiOptions = () => opts();
  try {
    assert.match(
      String(await appleMusicStreamingProvider.getArtworkUrl({
        entityType: "artist",
        providerId: "1419227",
        size: "origin",
      })),
      /3000x3000/,
    );
    assert.match(
      String(await appleMusicStreamingProvider.getArtworkUrl({
        entityType: "album",
        providerId: "1440904699",
        size: "origin",
      })),
      /1500x1500/,
    );
  } finally {
    (appleMusicStreamingProvider as any).apiOptions = originalApiOptions;
  }
});

test("maps Apple album tracks with ISRC, duration in seconds and track/disc numbers", async () => {
  const tracks = await getAppleAlbumTracks("1440904699", opts());
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].providerId, "1440904918");
  assert.equal(tracks[0].isrc, "GBUM71300776");
  assert.equal(tracks[0].explicit, false);
  assert.equal(tracks[0].duration, 214); // 214000ms -> 214s
  assert.equal(tracks[0].trackNumber, 4);
  assert.equal(tracks[0].volumeNumber, 1);
  assert.deepEqual(tracks.map((track) => track.playable), [true, false], "a song without playParams is greyed out in Apple Music");
});

test("maps a single Apple track and video", async () => {
  const track = await getAppleTrack("1440904918", opts());
  assert.equal(track.title, "Pompeii");
  const video = await getAppleVideo("1452310551", opts());
  assert.equal(video.providerId, "1452310551");
  assert.equal(video.isrc, "GBUM71300999");
  assert.equal(video.duration, 215);
  assert.equal(video.quality, "UHD");
  assert.equal(video.albumId, "1440653916");
  assert.equal(video.relatedTrackId, "1440653947");
  assert.ok(video.cover && !video.cover.includes("{w}"), "video artwork should be rendered");
});

test("artist albums returns all offers including spatial", async () => {
  const albums = await getAppleArtistAlbums("1419227", opts());
  assert.equal(albums.length, 2);
  const spatial = albums.find((a) => a.qualityTags?.includes("atmos"));
  assert.ok(spatial, "should include the Atmos album");
});

test("search routes Apple result buckets into neutral search results", async () => {
  const results = await searchApple("bastille", ["artists", "albums", "tracks", "videos"], 10, opts());
  assert.equal(results.artists.length, 1);
  assert.equal(results.albums.length, 2);
  assert.equal(results.tracks.length, 2);
  assert.equal(results.videos.length, 1);
});

test("renderAppleArtwork substitutes width/height/format placeholders", () => {
  const url = renderAppleArtwork({ url: "https://x/{w}x{h}bb.{f}" }, 640);
  assert.equal(url, "https://x/640x640bb.jpg");
  assert.equal(renderAppleArtwork(undefined), null);
});

test("renderAppleArtwork can request landscape music-video dimensions", () => {
  const url = renderAppleArtwork({ url: "https://x/{w}x{h}mv.{f}" }, 1920, 1080);
  assert.equal(url, "https://x/1920x1080mv.jpg");
});

test("Apple quality mapping translates raw traits into the neutral model", () => {
  assert.equal(appleMusicQualityMapping.toNeutralAudio("hi-res-lossless"), "hires-lossless");
  assert.equal(appleMusicQualityMapping.toNeutralAudio("lossless"), "lossless");
  assert.equal(appleMusicQualityMapping.toNeutralAudio("lossy-stereo"), "lossy");
  assert.equal(appleMusicQualityMapping.toNeutralAudio("atmos"), null);

  const neutral = appleMusicQualityMapping.toNeutral(["lossy-stereo", "hi-res-lossless", "atmos"]);
  assert.equal(neutral.audio, "hires-lossless"); // best stereo tier wins
  assert.deepEqual(neutral.spatial, ["atmos"]);

  assert.equal(appleMusicQualityMapping.fromNeutralAudio("lossless"), "lossless");
});

test("Apple music-video quality maps has4K to UHD and probes HLS when unknown", async () => {
  const { appleVideoQualityTag } = await import("./apple-music-quality.js");
  assert.equal(appleVideoQualityTag(true), "UHD");
  assert.equal(appleVideoQualityTag(false), null);
  assert.equal(appleVideoQualityTag(undefined), null);

  const video = await getAppleVideo("1452310551", opts());
  assert.equal(video.quality, "UHD");

  const { appleVideoQualityFromAttributes } = await import("./apple-music-video-probe.js");
  const hlsMaster = [
    "#EXTM3U",
    '#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=640x360',
    "a.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080',
    "b.m3u8",
  ].join("\n");
  const probed = await appleVideoQualityFromAttributes(
    {
      has4K: false,
      previews: [{ hlsUrl: "https://example.test/preview.m3u8" }],
    },
    {
      fetchImpl: async (url) => {
        assert.equal(url, "https://example.test/preview.m3u8");
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => hlsMaster,
        } as { ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> };
      },
    },
  );
  assert.equal(probed, "FHD");

  const stillUnknown = await appleVideoQualityFromAttributes(
    { has4K: false, previews: [] },
    { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) },
  );
  assert.equal(stillUnknown, null);
});

test("provider exposes core capability descriptor and conforms to interface", async () => {
  const { appleMusicStreamingProvider } = await import("./apple-music-provider.js");
  const provider = appleMusicStreamingProvider;

  assert.equal(provider.id, "apple-music");
  assert.equal(typeof provider.search, "function");
  assert.equal(typeof provider.getArtist, "function");
  assert.equal(typeof provider.getAlbum, "function");
  assert.equal(typeof provider.getAlbumTracks, "function");
  assert.equal(typeof provider.getTrack, "function");
  assert.equal(typeof provider.getVideo, "function");
  assert.equal(typeof provider.getArtworkUrl, "function");
  assert.equal(typeof provider.getAuthStatus, "function");

  // Detailed capabilities feature-gate the settings UI.
  assert.equal(provider.capabilities.catalogSearch, true);
  assert.equal(provider.capabilities.spatialAudio, true);
  assert.equal(provider.capabilities.lyrics, false);
  assert.equal("getLyrics" in provider, false);
  assert.equal(provider.capabilities.followedArtists, false);
  assert.deepEqual(provider.manifest.imports.supported, ["library-artists", "favorite-tracks", "playlist", "mix"]);
  assert.equal(provider.manifest.integration.catalogSource, "official-api");
  assert.equal(provider.manifest.integration.downloadSource, "native-cli");

  // Quality mapping is wired through the provider.
  const neutral = provider.qualityMapping!.toNeutral(["atmos", "lossless"]);
  assert.equal(neutral.audio, "lossless");
  assert.deepEqual(neutral.spatial, ["atmos"]);
});

test("lists that Apple Music refuses for a while are not reported as lists that are not there", async () => {
  await assert.rejects(
    getAppleImportSources({
      ...opts(),
      requestState: new ProviderRequestState(),
      fetchImpl: async (url) => url.includes("/me/recommendations") ? { ...await fixtureFetch(url), ok: false, status: 429 } : fixtureFetch(url),
    }),
    /request limit reached/,
  );
});

test("Apple import sources expose library artists and playlists through the common contract", async () => {
  const sources = await getAppleImportSources(opts());
  assert.deepEqual(
    sources.map((source) => source.category),
    ["library-artists", "favorite-tracks", "playlist", "mix"],
  );
  const playlist = sources.find((source) => source.category === "playlist");
  assert.equal(playlist?.lists?.[0]?.id, "p.test");
  assert.equal(playlist?.lists?.[0]?.title, "Apple Test Playlist");
  assert.equal(playlist?.lists?.[0]?.subtitle, "Fixture playlist");
  const mix = sources.find((source) => source.category === "mix");
  assert.equal(mix?.label, "Made for You");
  assert.equal(mix?.lists?.[0]?.id, "pl.made-for-you");
  assert.equal(mix?.lists?.[0]?.title, "New Music Mix");
  assert.equal(mix?.lists?.[0]?.subtitle, "Based on your listening");
  assert.deepEqual(
    mix?.lists?.map(({ title, personal }) => [title, personal]),
    [["New Music Mix", false], ["Chill Mix", true], ["danceXL 2021", false]],
    "every playlist of a recommendation, and which Apple made for this listener",
  );
  assert.equal(sources[1].summary?.itemCount, 1);
  const editorialMix = mix?.lists?.find((list) => list.id === "pl.dancexl-2021");
  assert.equal(editorialMix?.title, "danceXL 2021");
  // Multi-paragraph Apple editorial description must not become the list subtitle.
  assert.equal(editorialMix?.subtitle, "40 tracks");

  const libraryArtists = await getAppleArtistsForImportSource({ category: "library-artists" }, opts());
  assert.equal(libraryArtists.length, 1);
  assert.equal(libraryArtists[0].providerId, "1419227");
  assert.equal(libraryArtists[0].name, "Bastille");

  const favorites = await getAppleTracksForImportSource({ category: "favorite-tracks" }, opts());
  assert.deepEqual(favorites.map((track) => track.title), ["Pompeii"]);

  // A library song carries the catalogue song, with the ids and ISRC the rest of the app knows.
  const playlistTracks = await getAppleTracksForImportSource({ category: "playlist", listId: "p.test" }, opts());
  const mixTracks = await getAppleTracksForImportSource({ category: "mix", listId: "pl.made-for-you" }, opts());
  assert.equal(playlistTracks.length, 2);
  assert.ok(playlistTracks.every((track) => /^\d+$/.test(track.providerId) && track.isrc && track.artist.name === "Bastille"));
  assert.deepEqual(mixTracks.map((track) => track.providerId), playlistTracks.map((track) => track.providerId));
});

test("Apple import list subtitles keep short copy and omit editorial blobs", () => {
  assert.equal(shortImportListSubtitle("Based on your listening"), "Based on your listening");
  assert.equal(shortImportListSubtitle("Fresh picks for you"), "Fresh picks for you");
  assert.equal(
    shortImportListSubtitle("Rockhits uit 2021\n\nEDM is in de afgelopen tien jaar zo populair geworden."),
    null,
  );
  assert.equal(
    shortImportListSubtitle("<p>Short blurb</p><p>Longer editorial paragraph that should be omitted.</p>"),
    null,
  );
  assert.equal(
    shortImportListSubtitle("A".repeat(120)),
    `${"A".repeat(95)}…`,
  );
});

test("Apple credential validation probes the user's storefront", async () => {
  const validation = await validateAppleMusicCredentials(TEST_TOKEN, { fetchImpl: fixtureFetch });
  assert.equal(validation.storefront, "us");
});

test("Apple downloader config stays headless-safe and follows the app's lyric setting", () => {
  syncTokenToDownloader({ media_user_token: "user-token", storefront: "us" });
  const content = fs.readFileSync(APPLE_MUSIC_DOWNLOADER_CONFIG, "utf-8");
  // Upstream only prints "press Enter to try again" when this is false. With
  // stdin closed that prompt reads EOF and immediately retries forever, so a
  // headless run must exit and let the Discogenius queue own bounded retries.
  assert.match(content, /exit-on-error: true/);
  assert.doesNotMatch(content, /lrc-type:/);
  // embed-lrc MUST stay false: upstream apple-music-dl panics (nil TTML) on
  // tracks without lyrics, aborting the whole album download.
  assert.match(content, /embed-lrc: false/);
  assert.match(content, /save-lrc-file: false/);
  assert.match(content, /embed-cover: true/);
  assert.doesNotMatch(content, /mv-file-format:/);
  assert.match(content, /decrypt-m3u8-port: "127.0.0.1:10020"/);
  assert.match(content, /get-m3u8-port: "127.0.0.1:20020"/);
});

test("Apple wrapper host is the compose service name inside Docker", () => {
  assert.equal(resolveAppleWrapperHost({}), "127.0.0.1");
  assert.equal(resolveAppleWrapperHost({ DOCKER: "true" }), "apple-music-wrapper");
  assert.equal(resolveAppleWrapperHost({ DOCKER: "true", APPLE_MUSIC_WRAPPER_HOST: "wrapper" }), "wrapper");
});

test("saved wrapper success is downgraded when the sidecar is not reachable", () => {
  const saved = { status: "success", message: "Login completed." };
  const unavailable = reconcileWrapperLoginStatus(saved, {
    decryptPortOpen: false,
    m3u8PortOpen: false,
    successAgeMs: 60_000,
  });
  assert.equal(unavailable.status, "failed");
  assert.match(unavailable.message, /docker compose up -d apple-music-wrapper/);
  assert.match(unavailable.message, /Re-authenticate only if/);

  assert.deepEqual(reconcileWrapperLoginStatus(saved, {
    decryptPortOpen: true,
    m3u8PortOpen: true,
  }), saved);
});

test("a freshly restarted wrapper gets a short port-bind grace period", () => {
  const starting = reconcileWrapperLoginStatus(
    { status: "success", message: "Session found." },
    { decryptPortOpen: false, m3u8PortOpen: false, successAgeMs: 500 },
  );
  assert.equal(starting.status, "logging_in");
  assert.match(starting.message, /starting/);
});

test("wrapper reachability does not interrupt an in-progress login", () => {
  const loggingIn = { status: "logging_in", message: "Waiting for Apple." };
  assert.deepEqual(reconcileWrapperLoginStatus(loggingIn, {
    decryptPortOpen: false,
    m3u8PortOpen: false,
  }), loggingIn);
});

test("Apple provider saveCredentials never persists wrapper Apple account fields", async () => {
  const { appleMusicStreamingProvider } = await import("./apple-music-provider.js");
  const originalEnv = process.env.APPLE_MUSIC_USER_TOKEN;
  const originalDevEnv = process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
  delete process.env.APPLE_MUSIC_USER_TOKEN;
  delete process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
  try {
    // Even if a caller passes wrapper account fields, they must not reach disk:
    // the wrapper login flows through the transient trigger-file channel only.
    await appleMusicStreamingProvider.saveCredentials({
      mediaUserToken: "user-token",
      storefront: "us",
      wrapperAppleId: "test@example.com",
      wrapperApplePassword: "super-secret",
      validator: async () => ({ storefront: "us" }),
    });
    const token = loadStoredAppleMusicToken();
    assert.equal(token?.media_user_token, "user-token");
    assert.equal((token as unknown as Record<string, unknown> | null)?.wrapper_apple_id, undefined);
    assert.equal((token as unknown as Record<string, unknown> | null)?.wrapper_apple_password, undefined);
  } finally {
    if (originalEnv == null) {
      delete process.env.APPLE_MUSIC_USER_TOKEN;
    } else {
      process.env.APPLE_MUSIC_USER_TOKEN = originalEnv;
    }
    if (originalDevEnv == null) {
      delete process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
    } else {
      process.env.APPLE_MUSIC_DEVELOPER_TOKEN = originalDevEnv;
    }
  }
});

test("Apple web bearer token auto-resolution is cached across API header builds", async () => {
  const originalFetch = globalThis.fetch;
  const fakeBearer = [
    base64UrlJson({ typ: "JWT" }),
    base64UrlJson({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    "signature",
  ].join(".");
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    requestedUrls.push(String(url));
    if (String(url) === "https://music.apple.com") {
      return new Response('<script src="/assets/index~test.js"></script>', { status: 200 });
    }
    return new Response(`window.token="${fakeBearer}";`, { status: 200 });
  }) as typeof fetch;
  try {
    const token = { media_user_token: "user-token", storefront: "us" };
    const first = await buildAppleMusicApiHeaders(token);
    const second = await buildAppleMusicApiHeaders(token);
    assert.equal(first.Authorization, `Bearer ${fakeBearer}`);
    assert.equal(second.Authorization, `Bearer ${fakeBearer}`);
    assert.deepEqual(requestedUrls, ["https://music.apple.com", "https://music.apple.com/assets/index~test.js"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Apple catalog calls use the configured storefront when no explicit test token is supplied", async () => {
  const previousDevToken = process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
  const previousUserToken = process.env.APPLE_MUSIC_USER_TOKEN;
  const previousStorefront = process.env.APPLE_MUSIC_STOREFRONT;
  const requestedUrls: string[] = [];
  process.env.APPLE_MUSIC_DEVELOPER_TOKEN = "dev-token";
  process.env.APPLE_MUSIC_USER_TOKEN = "user-token";
  process.env.APPLE_MUSIC_STOREFRONT = "nl";
  const fetchImpl: FetchLike = async (url) => {
    requestedUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      async json() {
        return fixtureFor(url);
      },
    };
  };

  try {
    await searchApple("bastille", ["artists"], 10, { fetchImpl });
    assert.match(requestedUrls[0], /\/v1\/catalog\/nl\/search\?/);
  } finally {
    if (previousDevToken == null) {
      delete process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
    } else {
      process.env.APPLE_MUSIC_DEVELOPER_TOKEN = previousDevToken;
    }
    if (previousUserToken == null) {
      delete process.env.APPLE_MUSIC_USER_TOKEN;
    } else {
      process.env.APPLE_MUSIC_USER_TOKEN = previousUserToken;
    }
    if (previousStorefront == null) {
      delete process.env.APPLE_MUSIC_STOREFRONT;
    } else {
      process.env.APPLE_MUSIC_STOREFRONT = previousStorefront;
    }
  }
});

test("Apple downloader backend builds provider-id based tool invocations", () => {
  const previousStorefront = process.env.APPLE_MUSIC_STOREFRONT;
  process.env.APPLE_MUSIC_STOREFRONT = "us";
  try {
    const backend = new AppleMusicBackend();
    assert.deepEqual(
      backend.buildArgs("1440904699", {
        provider: "apple-music",
        entityType: "album",
        providerId: "1440904699",
        downloadPath: "/downloads/job",
        quality: "hi-res-lossless",
      }),
      ["--alac-max", "192000", "https://music.apple.com/us/album/1440904699"],
    );
    assert.deepEqual(
      backend.buildArgs("1440904918", {
        provider: "apple-music",
        entityType: "track",
        providerId: "1440904918",
        downloadPath: "/downloads/job",
        slot: "spatial",
        quality: "LOSSLESS",
      }),
      ["--song", "--atmos", "https://music.apple.com/us/song/1440904918"],
    );
    // A genuinely-lossy request downloads AAC 256 (Apple's lossy floor).
    assert.deepEqual(
      backend.buildArgs("1440904918", {
        provider: "apple-music",
        entityType: "track",
        providerId: "1440904918",
        downloadPath: "/downloads/job",
        slot: "stereo",
        quality: "LOSSY_STEREO",
      }),
      ["--song", "--aac", "https://music.apple.com/us/song/1440904918"],
    );
    // Apple stores its lossy-stereo catalog trait as HIGH in ProviderItems.
    assert.deepEqual(
      backend.buildArgs("1440904918", {
        provider: "apple-music",
        entityType: "track",
        providerId: "1440904918",
        downloadPath: "/downloads/job",
        slot: "stereo",
        quality: "HIGH",
      }),
      ["--song", "--aac", "https://music.apple.com/us/song/1440904918"],
    );
    assert.deepEqual(
      backend.buildArgs("1440904918", {
        provider: "apple-music",
        entityType: "track",
        providerId: "1440904918",
        downloadPath: "/downloads/job",
        slot: "stereo",
        quality: "HIRES_LOSSLESS",
      }),
      ["--song", "--alac-max", "192000", "https://music.apple.com/us/song/1440904918"],
    );
    assert.deepEqual(
      backend.buildArgs("1452310551", {
        provider: "apple-music",
        entityType: "video",
        providerId: "1452310551",
        downloadPath: "/downloads/job",
      }),
      ["--mv-audio-type", "atmos", "--mv-max", "2160", "https://music.apple.com/us/music-video/1452310551"],
    );
  } finally {
    if (previousStorefront == null) {
      delete process.env.APPLE_MUSIC_STOREFRONT;
    } else {
      process.env.APPLE_MUSIC_STOREFRONT = previousStorefront;
    }
  }
});

test("Apple audio arguments apply the configured stereo quality ceiling", () => {
  assert.deepEqual(appleAudioQualityArgs("HIRES_LOSSLESS", "low"), ["--aac"]);
  assert.deepEqual(appleAudioQualityArgs("HIRES_LOSSLESS", "normal"), ["--aac"]);
  assert.deepEqual(appleAudioQualityArgs("HIRES_LOSSLESS", "high"), ["--alac-max", "48000"]);
  assert.deepEqual(appleAudioQualityArgs("HIRES_LOSSLESS", "max"), ["--alac-max", "192000"]);
  assert.deepEqual(appleAudioQualityArgs("LOSSLESS", "max"), ["--alac-max", "48000"]);
  assert.deepEqual(appleAudioQualityArgs("HIGH", "max"), ["--aac"]);
});

test("Apple downloader URLs use the configured storefront", () => {
  const previousDevToken = process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
  const previousUserToken = process.env.APPLE_MUSIC_USER_TOKEN;
  const previousStorefront = process.env.APPLE_MUSIC_STOREFRONT;
  process.env.APPLE_MUSIC_DEVELOPER_TOKEN = "dev-token";
  process.env.APPLE_MUSIC_USER_TOKEN = "user-token";
  process.env.APPLE_MUSIC_STOREFRONT = "gb";
  try {
    const backend = new AppleMusicBackend();
    assert.deepEqual(
      backend.buildArgs("1440904918", {
        provider: "apple-music",
        entityType: "track",
        providerId: "1440904918",
        downloadPath: "/downloads/job",
      }),
      ["--song", "https://music.apple.com/gb/song/1440904918"],
    );
  } finally {
    if (previousDevToken == null) {
      delete process.env.APPLE_MUSIC_DEVELOPER_TOKEN;
    } else {
      process.env.APPLE_MUSIC_DEVELOPER_TOKEN = previousDevToken;
    }
    if (previousUserToken == null) {
      delete process.env.APPLE_MUSIC_USER_TOKEN;
    } else {
      process.env.APPLE_MUSIC_USER_TOKEN = previousUserToken;
    }
    if (previousStorefront == null) {
      delete process.env.APPLE_MUSIC_STOREFRONT;
    } else {
      process.env.APPLE_MUSIC_STOREFRONT = previousStorefront;
    }
  }
});

test("Apple downloader progress parser extracts track counts and provider ids from native output", () => {
  const trackLine = parseAppleDownloaderProgressLine("Track 2 of 13: songs");
  assert.deepEqual(trackLine, {
    currentFileNum: 2,
    totalFiles: 13,
    statusMessage: "Track 2 of 13: songs",
    trackStatus: "downloading",
  });

  const idLine = parseAppleDownloaderProgressLine("1440904918", {
    currentFileNum: 2,
    totalFiles: 13,
  });
  assert.equal(idLine?.currentProviderTrackId, "1440904918");
  assert.equal(idLine?.trackStatus, "downloading");

  const doneLine = parseAppleDownloaderProgressLine("Decrypted", {
    currentFileNum: 2,
    totalFiles: 13,
    providerTrackId: "1440904918",
  });
  assert.equal(doneLine?.currentProviderTrackId, "1440904918");
  assert.equal(doneLine?.trackStatus, "completed");

  const errorLine = parseAppleDownloaderProgressLine("Invalid media-user-token", {
    currentFileNum: 2,
    totalFiles: 13,
    providerTrackId: "1440904918",
  });
  assert.equal(errorLine?.trackStatus, "error");
  assert.equal(errorLine?.isError, true);

  // ALAC→AAC fallback is informational; must not fail the job (Amy soundtrack
  // job 211: "Unavailable, trying to dl aac-lc" with exit code 0).
  const aacFallback = parseAppleDownloaderProgressLine("Unavailable, trying to dl aac-lc", {
    currentFileNum: 12,
    totalFiles: 23,
    providerTrackId: "1440827418",
  });
  assert.equal(aacFallback?.isError, undefined);
  assert.equal(aacFallback?.trackStatus, "downloading");
  assert.match(String(aacFallback?.statusMessage), /aac-lc/i);

  // The success banner contains the word "Errors" and must NOT be treated as
  // a failure — misparsing it once failed completed downloads, whose cleanup
  // then deleted the finished files.
  const successBanner = parseAppleDownloaderProgressLine(
    "=======  [✔ ] Completed: 1/1  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 0  =======",
  );
  assert.equal(successBanner?.isError, undefined);
  assert.equal(successBanner?.trackStatus, "completed");

  const failureBanner = parseAppleDownloaderProgressLine(
    "=======  [✔ ] Completed: 0/1  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 1  =======",
  );
  assert.equal(failureBanner?.isError, true);
});

test("Apple downloader readiness snapshot exposes provisioning facts", async () => {
  const snapshot = await getAppleMusicDownloaderCapabilitySnapshot();
  assert.equal(typeof snapshot.downloaderBinary, "string");
  assert.equal(typeof snapshot.downloaderBinaryAvailable, "boolean");
  assert.equal(typeof snapshot.mp4BoxAvailable, "boolean");
  assert.equal(typeof snapshot.wrapperDecryptPortOpen, "boolean");
  assert.equal(typeof snapshot.wrapperM3u8PortOpen, "boolean");
});

test("Apple downloader binary default follows the upstream CLI name", () => {
  const previousBin = process.env.APPLE_MUSIC_DL_BIN;
  delete process.env.APPLE_MUSIC_DL_BIN;
  try {
    assert.equal(getAppleMusicDownloaderBinary(), "apple-music-dl");
    process.env.APPLE_MUSIC_DL_BIN = "custom-amdl";
    assert.equal(getAppleMusicDownloaderBinary(), "custom-amdl");
  } finally {
    if (previousBin == null) {
      delete process.env.APPLE_MUSIC_DL_BIN;
    } else {
      process.env.APPLE_MUSIC_DL_BIN = previousBin;
    }
  }
});

test("Apple downloader prerequisite summary names every missing live dependency", () => {
  const missing = describeAppleDownloaderMissingPrerequisites({
    authenticated: true,
    downloaderBinary: "apple-music-dl",
    downloaderBinaryAvailable: false,
    mp4BoxAvailable: false,
    mp4DecryptAvailable: false,
    wrapperDecryptPortOpen: false,
    wrapperM3u8PortOpen: false,
    downloaderConfigExists: true,
    downloaderWorkingDirectory: "/config/providers/apple-music/.amdl",
  });
  assert.deepEqual(missing, [
    "downloader binary (apple-music-dl)",
    "MP4Box",
    "decryption wrapper port 10020",
    "decryption wrapper port 20020",
  ]);
});

test("parseMediaUrl / getMediaUrl round-trip Apple URLs", async () => {
  const { appleMusicStreamingProvider } = await import("./apple-music-provider.js");
  const parsed = appleMusicStreamingProvider.parseMediaUrl!(
    "https://music.apple.com/us/album/bad-blood/1440904699",
  );
  assert.deepEqual(parsed, { type: "album", providerId: "1440904699" });

  const song = appleMusicStreamingProvider.parseMediaUrl!(
    "https://music.apple.com/us/song/pompeii/1440904918",
  );
  assert.deepEqual(song, { type: "track", providerId: "1440904918" });

  assert.equal(
    appleMusicStreamingProvider.getMediaUrl!("track", "1440904918"),
    "https://music.apple.com/us/song/1440904918",
  );

  // A URL built by getMediaUrl (slug-less) must parse back to the same id/type.
  for (const [type, id] of [["album", "1440904699"], ["track", "1440904918"], ["video", "1452310551"]] as const) {
    const built = appleMusicStreamingProvider.getMediaUrl!(type, id);
    assert.deepEqual(appleMusicStreamingProvider.parseMediaUrl!(built), { type, providerId: id }, `round-trip ${type}`);
  }
});

function createMockChildProcess(stdoutLines: string[], exitCode: number) {
  const cp = new EventEmitter() as any;
  cp.stdout = new PassThrough();
  cp.stderr = new PassThrough();
  cp.kill = () => {};
  queueMicrotask(() => {
    for (const line of stdoutLines) {
      cp.stdout.write(line + "\n");
    }
    cp.stdout.end();
    cp.stderr.end();
    cp.emit("close", exitCode);
  });
  return cp;
}

test("isAppleUnavailableTrackError identifies unavailable tracks and excludes session/fallback messages", () => {
  assert.equal(isAppleUnavailableTrackError("Failed to dl aac-lc: Unavailable"), true);
  assert.equal(isAppleUnavailableTrackError("Failed to dl aac-lc via lite-server: Unavailable"), true);
  assert.equal(isAppleUnavailableTrackError("Unavailable"), true);
  assert.equal(isAppleUnavailableTrackError("Unavailable, trying to dl aac-lc"), false);
  assert.equal(isAppleUnavailableTrackError("Invalid media-user-token"), false);
  assert.equal(isAppleUnavailableTrackError("Error reading response from device: EOF"), false);
  assert.equal(isAppleUnavailableTrackError("503 Service Unavailable"), false);
});

test("recorded downloader output with Failed to dl aac-lc: Unavailable parses track error and partial summary", () => {
  const recordedLines = [
    "Track 1 of 3: songs",
    "1440904918",
    "Downloading 1440904918",
    "Downloaded",
    "Decrypted",
    "Track 2 of 3: songs",
    "1440904919",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
    "Track 3 of 3: songs",
    "1440904920",
    "Downloading 1440904920",
    "Downloaded",
    "Decrypted",
    "=======  [✔ ] Completed: 2/3  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 1  =======",
    "Error detected, exiting...",
  ];

  const current: { currentFileNum?: number; totalFiles?: number; providerTrackId?: string } = {};
  const events = [];
  for (const line of recordedLines) {
    const event = parseAppleDownloaderProgressLine(line, current);
    if (event) {
      if (event.currentFileNum !== undefined) {
        if (current.currentFileNum !== event.currentFileNum) current.providerTrackId = undefined;
        current.currentFileNum = event.currentFileNum;
      }
      if (event.totalFiles !== undefined) current.totalFiles = event.totalFiles;
      if (event.currentProviderTrackId) current.providerTrackId = event.currentProviderTrackId;
      events.push({ line, event });
    }
  }

  // Track 2 error line
  const errorEvent = events.find((e) => e.line === "Failed to dl aac-lc: Unavailable")?.event;
  assert.equal(errorEvent?.isError, true);
  assert.equal(errorEvent?.trackStatus, "error");
  assert.equal(errorEvent?.currentProviderTrackId, "1440904919");
  assert.equal(errorEvent?.statusMessage, "Failed to dl aac-lc: Unavailable");

  // Summary banner line: Completed 2/3 with 1 error is NOT an overall process failure
  const summaryEvent = events.find((e) => e.line.includes("Completed: 2/3"))?.event;
  assert.equal(summaryEvent?.isError, undefined);
  assert.equal(summaryEvent?.trackStatus, "completed");
  assert.deepEqual(summaryEvent?.summary, { completed: 2, total: 3, errors: 1 });

  // Upstream exit notice after exit-on-error must not be parsed as a failure
  const exitNotice = events.find((e) => e.line.includes("Error detected, exiting"))?.event;
  assert.equal(exitNotice?.isError, undefined);
});

test("Apple downloader backend downloads available album tracks and records unavailable track without failing album", async () => {
  const recordedLines = [
    "Track 1 of 3: songs",
    "1440904918",
    "Downloading 1440904918",
    "Downloaded",
    "Decrypted",
    "Track 2 of 3: songs",
    "1440904919",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
    "Track 3 of 3: songs",
    "1440904920",
    "Downloading 1440904920",
    "Downloaded",
    "Decrypted",
    "=======  [✔ ] Completed: 2/3  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 1  =======",
    "Error detected, exiting...",
  ];

  const recordedUnavailable: Array<{ id: string; reason: string }> = [];
  const progressEmissions: any[] = [];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-1-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(recordedLines, 1),
    recordUnavailableTrack: async (id, reason) => {
      recordedUnavailable.push({ id, reason });
    },
    countMediaFiles: () => 2,
  });

  // Must not reject even though amdl exited with code 1
  await backend.download(
    {
      provider: "apple-music",
      entityType: "album",
      providerId: "1440904699",
      downloadPath: testDownloadDir,
      trackIds: ["1440904918", "1440904919", "1440904920"],
    },
    {
      onProgress: (p) => progressEmissions.push(p),
    },
  );

  // Unavailable track recorded with exact reason
  assert.deepEqual(recordedUnavailable, [
    { id: "1440904919", reason: "Failed to dl aac-lc: Unavailable" },
  ]);

  // Track 2 was emitted as error in progress
  const track2Progress = progressEmissions.find((p) => p.currentProviderTrackId === "1440904919" && p.trackStatus === "error");
  assert.ok(track2Progress);
  assert.equal(track2Progress.statusMessage, "Failed to dl aac-lc: Unavailable");

  // Final progress emission contains warningMessage and completedWithWarning outcome (#97)
  const finalProgress = progressEmissions[progressEmissions.length - 1];
  assert.equal(finalProgress.outcome, "completedWithWarning");
  assert.ok(finalProgress.warningMessage);
  assert.match(finalProgress.warningMessage, /1 unavailable track/);
  assert.match(finalProgress.warningMessage, /1440904919/);
});

test("Apple downloader backend rejects single-track request with ProviderUnavailableError on Failed to dl aac-lc", async () => {
  const singleTrackLines = [
    "Track 1 of 1: songs",
    "1440904919",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
    "=======  [✔ ] Completed: 0/1  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 1  =======",
    "Error detected, exiting...",
  ];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-2-"));
  let playable = true;

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(singleTrackLines, 1),
    recordUnavailableTrack: () => {},
    countMediaFiles: () => 0,
    getTrack: async () => ({ playable }),
  });

  for (const [listed, failure] of [[true, "transient"], [false, "permanent"]] as const) {
    playable = listed;
    await assert.rejects(
      () => backend.download(
        {
          provider: "apple-music",
          entityType: "track",
          providerId: "1440904919",
          downloadPath: testDownloadDir,
        },
        { onProgress: () => {} },
      ),
      (err: any) => {
        assert.ok(err instanceof ProviderUnavailableError);
        assert.equal(err.provider, "apple-music");
        assert.equal(err.providerId, "1440904919");
        assert.equal(classifyDownloadFailure(err), failure);
        return true;
      },
    );
  }
});

test("Apple downloader backend rejects with ProviderAuthError on decryption/session error", async () => {
  const sessionErrorLines = [
    "Track 1 of 2: songs",
    "1440904918",
    "Error reading response from device: EOF",
    "Error detected, exiting...",
  ];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-3-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(sessionErrorLines, 1),
    recordUnavailableTrack: () => {},
    countMediaFiles: () => 0,
  });

  await assert.rejects(
    () => backend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: "1440904699",
        downloadPath: testDownloadDir,
      },
      { onProgress: () => {} },
    ),
    (err: any) => {
      assert.ok(err instanceof ProviderAuthError);
      assert.equal(err.provider, "apple-music");
      assert.equal(err.code, "session_expired");
      assert.match(err.message, /Apple Music decryption failed because the wrapper session expired/);
      return true;
    },
  );
});

test("Apple downloader backend rejects when all album tracks are unavailable", async () => {
  const allUnavailableLines = [
    "Track 1 of 2: songs",
    "1440904918",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
    "Track 2 of 2: songs",
    "1440904919",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
    "=======  [✔ ] Completed: 0/2  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 2  =======",
    "Error detected, exiting...",
  ];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-4-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(allUnavailableLines, 1),
    recordUnavailableTrack: () => {},
    countMediaFiles: () => 0,
  });

  await assert.rejects(
    () => backend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: "1440904699",
        downloadPath: testDownloadDir,
      },
      { onProgress: () => {} },
    ),
    (err: any) => {
      assert.ok(err instanceof ProviderUnavailableError);
      assert.equal(err.provider, "apple-music");
      assert.equal(err.entityType, "album");
      assert.match(err.message, /All tracks unavailable/);
      return true;
    },
  );
});

test("recordUnavailableAppleTrack does not stick unavailable on the first ripper Unavailable line", async () => {
  const { initDatabase, db } = await import("../../../database.js");
  initDatabase();
  const testTrackId = "999999999";
  db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('apple-music', 'track', ?, 'Test Track', 'available')
    ON CONFLICT(provider, entity_type, provider_id) DO UPDATE SET availability = 'available'
  `).run(testTrackId);

  let staleCalled = false;
  await recordUnavailableAppleTrack(testTrackId, "Failed to dl aac-lc: Unavailable", {
    database: db,
    markStale: () => {
      staleCalled = true;
      return "rev-1";
    },
  });

  assert.equal(staleCalled, false);
  const row = db.prepare(`
    SELECT availability, availability_reason FROM ProviderItems
    WHERE provider = 'apple-music' AND entity_type = 'track' AND provider_id = ?
  `).get(testTrackId) as { availability: string; availability_reason: string | null };

  assert.equal(row.availability, "available");
  assert.equal(row.availability_reason, null);
});

test("Apple downloader backend resumes remaining tracks when exit-on-error stops album after unavailable track", async () => {
  const albumOutputEarlyExit = [
    "Track 1 of 3: songs",
    "1440904918",
    "Downloading 1440904918",
    "Downloaded",
    "Decrypted",
    "Track 2 of 3: songs",
    "1440904919",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
  ];
  const track3Output = [
    "Track 1 of 1: songs",
    "1440904920",
    "Downloading 1440904920",
    "Downloaded",
    "Decrypted",
    "=======  [✔ ] Completed: 1/1  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 0  =======",
  ];

  const spawnedCalls: Array<{ binary: string; args: string[] }> = [];
  const recordedUnavailable: Array<{ id: string; reason: string }> = [];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-resume-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: (bin: any, args: any) => {
      const argList: string[] = Array.isArray(args) ? args : [];
      spawnedCalls.push({ binary: String(bin), args: argList });
      if (argList.some((a: string) => a.includes("/album/"))) {
        return createMockChildProcess(albumOutputEarlyExit, 1);
      }
      return createMockChildProcess(track3Output, 0);
    },
    recordUnavailableTrack: async (id, reason) => {
      recordedUnavailable.push({ id, reason });
    },
    countMediaFiles: () => 2,
  });

  await backend.download(
    {
      provider: "apple-music",
      entityType: "album",
      providerId: "1440904699",
      trackIds: ["1440904918", "1440904919", "1440904920"],
      downloadPath: testDownloadDir,
    },
    { onProgress: () => {} },
  );

  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[0].args.some((a) => a.includes("/album/1440904699")));
  assert.ok(spawnedCalls[1].args.some((a) => a.includes("/song/1440904920")));
  assert.deepEqual(recordedUnavailable, [
    { id: "1440904919", reason: "Failed to dl aac-lc: Unavailable" },
  ]);
});

test("Apple downloader backend rejects when fatal other error occurs even if completed files exist on disk", async () => {
  const fatalErrorLines = [
    "Track 1 of 2: songs",
    "1440904918",
    "Downloading 1440904918",
    "Downloaded",
    "Decrypted",
    "Track 2 of 2: songs",
    "1440904919",
    "503 Service Unavailable: upstream connection reset",
  ];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-fatal-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(fatalErrorLines, 1),
    recordUnavailableTrack: () => {},
    countMediaFiles: () => 1,
  });

  await assert.rejects(
    () => backend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: "1440904699",
        trackIds: ["1440904918", "1440904919"],
        downloadPath: testDownloadDir,
      },
      { onProgress: () => {} },
    ),
    (err: any) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /503 Service Unavailable/);
      return true;
    },
  );
});

test("Apple downloader backend ignores preexisting leftover files in reused download directory", async () => {
  const allUnavailableLines = [
    "Track 1 of 1: songs",
    "1440904918",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
  ];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-leftover-"));
  fs.writeFileSync(path.join(testDownloadDir, "leftover_old_file.m4a"), "dummy");

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(allUnavailableLines, 1),
    recordUnavailableTrack: () => {},
  });

  await assert.rejects(
    () => backend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: "1440904699",
        trackIds: ["1440904918"],
        downloadPath: testDownloadDir,
      },
      { onProgress: () => {} },
    ),
    (err: any) => {
      assert.ok(err instanceof ProviderUnavailableError);
      assert.match(err.message, /All tracks unavailable/);
      return true;
    },
  );
});

test("Apple downloader backend resolves file-N unavailable keys to provider track ID from album track list", async () => {
  const linesWithoutTrackId = [
    "Track 1 of 2: songs",
    "1440904918",
    "Downloading 1440904918",
    "Downloaded",
    "Decrypted",
    "Track 2 of 2: songs",
    "Unavailable, trying to dl aac-lc",
    "Failed to dl aac-lc: Unavailable",
  ];
  const recordedUnavailable: Array<{ id: string; reason: string }> = [];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-test-filen-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => createMockChildProcess(linesWithoutTrackId, 1),
    recordUnavailableTrack: async (id, reason) => {
      recordedUnavailable.push({ id, reason });
    },
    countMediaFiles: () => 1,
  });

  await backend.download(
    {
      provider: "apple-music",
      entityType: "album",
      providerId: "1440904699",
      trackIds: ["1440904918", "1440904919"],
      downloadPath: testDownloadDir,
    },
    { onProgress: () => {} },
  );

  assert.deepEqual(recordedUnavailable, [
    { id: "1440904919", reason: "Failed to dl aac-lc: Unavailable" },
  ]);
});

test("resolveAppleAlbumTrackIds resolves track IDs from ProviderItems with entity_type='release' (#98)", async () => {
  const { initDatabase, db } = await import("../../../database.js");
  initDatabase();

  const albumId = "release-item-test-1";
  const track1Id = "apple-track-res-1";
  const track2Id = "apple-track-res-2";

  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
    VALUES (8001, 'apple-music', 'release', ?, 'Test Album Release', 'available')
    ON CONFLICT(provider, entity_type, provider_id) DO UPDATE SET availability = 'available'
  `).run(albumId);

  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
    VALUES (8002, 'apple-music', 'track', ?, 'Track 1', 'available')
    ON CONFLICT(provider, entity_type, provider_id) DO UPDATE SET availability = 'available'
  `).run(track1Id);

  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
    VALUES (8003, 'apple-music', 'track', ?, 'Track 2', 'available')
    ON CONFLICT(provider, entity_type, provider_id) DO UPDATE SET availability = 'available'
  `).run(track2Id);

  db.prepare(`
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (8001, 8002, 1, 1)
    ON CONFLICT(provider_edition_item_id, medium_position, position) DO UPDATE SET member_item_id = 8002
  `).run();

  db.prepare(`
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (8001, 8003, 1, 2)
    ON CONFLICT(provider_edition_item_id, medium_position, position) DO UPDATE SET member_item_id = 8003
  `).run();

  const resolved = resolveAppleAlbumTrackIds(albumId, { database: db });
  assert.deepEqual(resolved, [track1Id, track2Id]);
});

test("replaying named albums with first-track failure downloads remaining tracks without failing whole album (#98)", async () => {
  const namedAlbums = [
    { title: "Collected", providerAlbumId: "1440897164", t1: "1440897165", t2: "1440897166" },
    { title: "Time Signatures: A Career Retrospective", providerAlbumId: "1440812345", t1: "1440812346", t2: "1440812347" },
    { title: "Renovating->Diverse City", providerAlbumId: "1440867890", t1: "1440867891", t2: "1440867892" },
    { title: "Music by Ry Cooder", providerAlbumId: "1440899999", t1: "1440899991", t2: "1440899992" },
  ];

  for (const album of namedAlbums) {
    const primaryAlbumLines = [
      "Track 1 of 2: songs",
      album.t1,
      "Unavailable, trying to dl aac-lc",
      "Failed to dl aac-lc: Unavailable",
      "Error detected, exiting...",
    ];
    const followUpTrack2Lines = [
      "Track 1 of 1: songs",
      album.t2,
      `Downloading ${album.t2}`,
      "Downloaded",
      "Decrypted",
      "=======  [✔ ] Completed: 1/1  |  [⚠ ] Warnings: 0  |  [✖ ] Errors: 0  =======",
    ];

    const spawnedCalls: Array<{ args: string[] }> = [];
    const recordedUnavailable: Array<{ id: string; reason: string }> = [];
    const progressEmissions: any[] = [];
    const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-named-album-"));

    const backend = new AppleMusicBackend({
      preflight: async () => {},
      spawn: ((command: string, args: string[]) => {
        spawnedCalls.push({ args });
        if (args.some((a) => a.includes(`/album/${album.providerAlbumId}`))) {
          return createMockChildProcess(primaryAlbumLines, 1);
        }
        if (args.some((a) => a.includes(`/song/${album.t2}`))) {
          return createMockChildProcess(followUpTrack2Lines, 0);
        }
        return createMockChildProcess([], 1);
      }) as any,
      recordUnavailableTrack: async (id, reason) => {
        recordedUnavailable.push({ id, reason });
      },
      countMediaFiles: () => 1,
    });

    await backend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: album.providerAlbumId,
        trackIds: [album.t1, album.t2],
        downloadPath: testDownloadDir,
      },
      {
        onProgress: (p) => progressEmissions.push(p),
      },
    );

    // Initial album process followed by single-track follow-up for track 2
    assert.equal(spawnedCalls.length, 2, `Expected 2 spawn calls for ${album.title}`);
    assert.ok(spawnedCalls[0].args.some((a) => a.includes(`/album/${album.providerAlbumId}`)));
    assert.ok(spawnedCalls[1].args.some((a) => a.includes(`/song/${album.t2}`)));

    // Track 1 recorded as unavailable
    assert.deepEqual(recordedUnavailable, [
      { id: album.t1, reason: "Failed to dl aac-lc: Unavailable" },
    ]);

    // Final progress has warningMessage and completedWithWarning outcome (#97)
    const lastProgress = progressEmissions[progressEmissions.length - 1];
    assert.equal(lastProgress.outcome, "completedWithWarning");
    assert.ok(lastProgress.warningMessage, `Expected warningMessage on ${album.title}`);
    assert.match(lastProgress.warningMessage, /Completed with 1 unavailable track\(s\)/);
  }
});

test("Apple downloader backend handles stderr Failed to dl aac-lc: Unavailable without exited-with-code prefix (#98)", async () => {
  const testTrackId = "1440904999";
  const recordedUnavailable: Array<{ id: string; reason: string }> = [];
  const testDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-dl-stderr-test-"));

  const backend = new AppleMusicBackend({
    preflight: async () => {},
    spawn: () => {
      const cp = new EventEmitter() as any;
      cp.stdout = new PassThrough();
      cp.stderr = new PassThrough();
      cp.kill = () => {};
      queueMicrotask(() => {
        cp.stderr.write("Failed to dl aac-lc: Unavailable\n");
        cp.stdout.end();
        cp.stderr.end();
        cp.emit("close", 1);
      });
      return cp;
    },
    recordUnavailableTrack: async (id, reason) => {
      recordedUnavailable.push({ id, reason });
    },
    countMediaFiles: () => 0,
  });

  await assert.rejects(
    () => backend.download(
      {
        provider: "apple-music",
        entityType: "track",
        providerId: testTrackId,
        downloadPath: testDownloadDir,
      },
      { onProgress: () => {} },
    ),
    (err: any) => {
      assert.ok(err instanceof ProviderUnavailableError);
      assert.equal(err.message, "Failed to dl aac-lc: Unavailable");
      return true;
    },
  );
});

test("albums are looked up by barcode, twenty-five in one question", async () => {
  const asked: string[][] = [];
  const barcodes = Array.from({ length: 26 }, (_, index) => String(600000000000 + index));
  const albums = await getAppleAlbumsByBarcode(barcodes, {
    token: TEST_TOKEN,
    fetchImpl: async (url) => {
      const codes = new URL(String(url)).searchParams.get("filter[upc]")!.split(",");
      asked.push(codes);
      return { ok: true, status: 200, json: async () => ({ data: codes.length === 1 ? [] : ARTIST_ALBUMS_RESPONSE.data.slice(0, 1) }) };
    },
  });
  assert.deepEqual(asked.map(({ length }) => length), [25, 1]);
  assert.deepEqual(albums.map(({ title, upc }) => [title, upc]), [["Bad Blood", "00602537312733"]]);
});

test("every page of an artist's albums is read, with the names of all their artists", async () => {
  const asked: string[] = [];
  const album = (id: string, artists: object[]) => ({ id, type: "albums", attributes: { name: `Album ${id}`, artistName: "One & Two" }, relationships: { artists: { data: artists } } });
  const albums = await getAppleArtistAlbums("5", {
    token: TEST_TOKEN,
    fetchImpl: async (url) => {
      const { pathname, searchParams } = new URL(String(url));
      asked.push(`${searchParams.get("offset") ?? 0} ${searchParams.get("limit")} ${searchParams.get("extend")} ${searchParams.get("include")}`);
      const body = searchParams.get("offset") === "100"
        ? { data: [album("2", [{ id: "9", type: "artists" }])] }
        : { data: [album("1", [{ id: "9", type: "artists", attributes: { name: "One" } }, { id: "8", type: "artists", attributes: { name: "Two" } }])], next: `${pathname}?offset=100` };
      return { ok: true, status: 200, json: async () => body };
    },
  });
  assert.deepEqual(asked, ["0 100 audioVariants artists", "100 100 audioVariants artists"], "Apple's link to the next page forgets the rest");
  assert.deepEqual(albums.map(({ title, artists }) => [title, artists?.map(({ providerId, name }) => [providerId, name])]), [
    ["Album 1", [["9", "One"], ["8", "Two"]]],
    ["Album 2", [["9", "One & Two"]]],
  ]);
});

test("AppleMusicBackend serializes concurrent downloads so shared config.yaml downloadPath is not clobbered", async () => {
  const { EventEmitter } = await import("node:events");
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { AppleMusicBackend } = await import("./apple-music-backend.js");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "apple-lock-test-"));
  const dirA = path.join(tempDir, "a");
  const dirB = path.join(tempDir, "b");
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstHold = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let spawnCount = 0;

  const backend = new AppleMusicBackend({
    loadToken: () => TEST_TOKEN,
    preflight: async () => {},
    syncToken: (_token, downloadPath) => {
      events.push(`sync:${path.basename(String(downloadPath))}`);
    },
    listMediaFiles: () => new Set(),
    countMediaFiles: () => 1,
    spawn: () => {
      const idx = ++spawnCount;
      const cp = new EventEmitter() as any;
      cp.stdout = new EventEmitter();
      cp.stderr = new EventEmitter();
      cp.kill = () => {};
      events.push(`spawn:${idx}`);
      if (idx === 1) {
        void firstHold.then(() => {
          events.push("exit:1");
          cp.emit("close", 0);
        });
      } else {
        setImmediate(() => {
          events.push("exit:2");
          cp.emit("close", 0);
        });
      }
      return cp;
    },
  });

  try {
    const first = backend.download(
      { provider: "apple-music", entityType: "track", providerId: "1", downloadPath: dirA, quality: "LOSSLESS", slot: "stereo" },
      { onProgress: () => {} },
    );
    const second = backend.download(
      { provider: "apple-music", entityType: "track", providerId: "2", downloadPath: dirB, quality: "LOSSLESS", slot: "spatial" },
      { onProgress: () => {} },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(events, ["sync:a", "spawn:1"], "second download must wait until first releases config.yaml lock");
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(events, ["sync:a", "spawn:1", "exit:1", "sync:b", "spawn:2", "exit:2"]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
