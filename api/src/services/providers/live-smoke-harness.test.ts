import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  ALL_LIVE_SMOKE_PROVIDERS,
  assertNoBreakingShapeDrift,
  assertNoSecretsInOutput,
  captureLogsWithRedactionCheck,
  classifyLiveSmokeError,
  collectCredentialSecrets,
  compareResponseShape,
  createBudgetedFetch,
  formatShapeDriftReport,
  LiveSmokeAuthError,
  MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER,
  parseLiveSmokeProviders,
  redactSecrets,
  RequestBudget,
  RequestBudgetExceededError,
  runAppleMusicLiveSmoke,
  runDeezerLiveSmoke,
  runTidalLiveSmoke,
  runYouTubeMusicLiveSmoke,
  type LiveSmokeFetch,
} from "./live-smoke-harness.js";
import {
  ALBUM_RESPONSE as APPLE_ALBUM_FIXTURE,
  USER_STOREFRONT_RESPONSE as APPLE_STOREFRONT_FIXTURE,
} from "./apple-music/apple-music-fixtures.js";
import {
  DEEZER_ALBUM_FIXTURE,
  DEEZER_GET_USER_DATA_FIXTURE,
} from "./deezer/deezer-fixtures.js";
import {
  TIDAL_OPENAPI_ALBUMS_RESPONSE_FIXTURE,
  TIDAL_SESSION_RESPONSE_FIXTURE,
} from "./tidal/tidal-fixtures.js";
import {
  YOUTUBE_MUSIC_ALBUM_FIXTURE,
  YOUTUBE_MUSIC_SEARCH_FIXTURE,
} from "./youtube-music/youtube-music-fixtures.js";
import type { YtMusicBridge } from "./youtube-music/ytmusicapi-bridge.js";

const tempDirs: string[] = [];

function makeTempConfigDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-live-smoke-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeProviderFile(configDir: string, relPath: string, content: string): string {
  const fullPath = path.join(configDir, "providers", relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseLiveSmokeProviders respects PROVIDERS comma lists, aliases, and rejects unknown names", () => {
  assert.deepEqual(parseLiveSmokeProviders(undefined), [...ALL_LIVE_SMOKE_PROVIDERS]);
  assert.deepEqual(parseLiveSmokeProviders(""), [...ALL_LIVE_SMOKE_PROVIDERS]);
  assert.deepEqual(parseLiveSmokeProviders("tidal,deezer"), ["tidal", "deezer"]);
  assert.deepEqual(
    parseLiveSmokeProviders("apple, youtube, apple-music, ytmusic"),
    ["apple-music", "youtube-music"],
  );
  assert.throws(() => parseLiveSmokeProviders("tidal,unknown-service"), /Unknown provider/);
});

test("RequestBudget enforces the 5-request ceiling per provider", async () => {
  const budget = new RequestBudget("tidal");
  const fetcher = createBudgetedFetch(budget, async () => ({
    ok: true,
    status: 200,
    async json() {
      return {};
    },
  }));

  for (let i = 0; i < MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER; i += 1) {
    await fetcher(`https://api.tidal.com/v1/test/${i}?token=secret`);
  }
  assert.equal(budget.count, 5);
  assert.equal(budget.endpoints[0], "https://api.tidal.com/v1/test/0");

  await assert.rejects(
    () => fetcher("https://api.tidal.com/v1/test/overflow"),
    (error: unknown) => error instanceof RequestBudgetExceededError,
  );
});

test("classifyLiveSmokeError separates region/geo-blocks from auth failures", () => {
  assert.equal(classifyLiveSmokeError("tidal", new Error("blocked"), { status: 451 }), "region");
  assert.equal(classifyLiveSmokeError("tidal", new Error("Content is not available in your country"), { status: 403 }), "region");
  assert.equal(classifyLiveSmokeError("tidal", new Error("Asset blocked"), { status: 401, subStatus: 4005 }), "region");
  assert.equal(classifyLiveSmokeError("deezer", new Error("Deezer is not available in your country")), "region");
  assert.equal(classifyLiveSmokeError("youtube-music", new Error("Video unavailable in your region")), "region");

  assert.equal(classifyLiveSmokeError("tidal", new Error("Unauthorized"), { status: 401 }), "auth");
  assert.equal(classifyLiveSmokeError("deezer", new Error("Deezer ARL is invalid or expired."), { status: 401 }), "auth");
  assert.equal(classifyLiveSmokeError("apple-music", new Error("Invalid media-user-token"), { status: 403 }), "auth");
  assert.equal(classifyLiveSmokeError("youtube-music", new Error("Please provide authentication")), "auth");
});

test("secret collection, redaction, and leak assertions never print token values, cookies, or ARLs", async () => {
  const dir = makeTempConfigDir();
  const fakeArl = "a1b2c3d4".repeat(24);
  const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signaturevalue123456";
  const fakeRefresh = "tidal-refresh-secret-987654321";
  const fakeAppleMut = "apple-media-user-token-secret-xyz";
  const fakeYtCookie = "SAPISID=supersecretcookieval12345; SID=anothersecretcookie67890";

  writeProviderFile(dir, "tidal/token.json", JSON.stringify({ access_token: fakeJwt, refresh_token: fakeRefresh }));
  writeProviderFile(dir, "deezer/auth.json", JSON.stringify({ arl: fakeArl }));
  writeProviderFile(dir, "apple-music/token.json", JSON.stringify({ media_user_token: fakeAppleMut }));
  writeProviderFile(dir, "youtube-music/browser.json", JSON.stringify({ Cookie: fakeYtCookie }));
  writeProviderFile(
    dir,
    "youtube-music/cookies.txt",
    ".youtube.com\tTRUE\t/\tTRUE\t2147483647\tLOGIN_INFO\tlogin-info-secret-value-999\n",
  );

  const secrets = collectCredentialSecrets(dir);
  const dirty = `Bearer ${fakeJwt} arl=${fakeArl} mut=${fakeAppleMut} refresh=${fakeRefresh} cookie=supersecretcookieval12345 login=login-info-secret-value-999`;
  const clean = redactSecrets(dirty, secrets);

  for (const rawSecret of [fakeJwt, fakeArl, fakeRefresh, fakeAppleMut, "supersecretcookieval12345", "login-info-secret-value-999"]) {
    assert.equal(clean.includes(rawSecret), false, `expected secret to be redacted from: ${clean}`);
  }
  assertNoSecretsInOutput(clean, secrets);

  assert.throws(
    () => assertNoSecretsInOutput(`leaked ${fakeRefresh}`, secrets),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /tidal\.refresh_token/);
      assert.equal(error.message.includes(fakeRefresh), false, "error message must not echo the leaked secret");
      return true;
    },
  );

  await assert.rejects(
    () => captureLogsWithRedactionCheck(secrets, async () => {
      console.log(`accidental raw log: ${fakeAppleMut}`);
    }),
    /apple\.media_user_token/,
  );
});

test("compareResponseShape surfaces breaking drift while allowing additive live keys", () => {
  const fixture = {
    data: [{ id: "1", attributes: { name: "Bad Blood", trackCount: 12, optionalField: "x" } }],
  };
  const liveWithExtra = {
    data: [{ id: "2", attributes: { name: "Bad Blood", trackCount: 12, newLiveField: true } }],
    meta: { requestId: "abc" },
  };

  const okReport = compareResponseShape(fixture, liveWithExtra, {
    optionalPaths: ["$.data[0].attributes.optionalField"],
  });
  assertNoBreakingShapeDrift("test.ok", okReport);
  assert.ok(okReport.extraPaths.includes("$.meta"));
  assert.ok(okReport.extraPaths.includes("$.data[0].attributes.newLiveField"));
  assert.match(formatShapeDriftReport("test.ok", okReport), /extraKeys\(2\)/);

  const brokenLive = {
    data: [{ id: 999, attributes: { name: "Bad Blood" } }],
  };
  const brokenReport = compareResponseShape(fixture, brokenLive);
  assert.ok(brokenReport.missingPaths.includes("$.data[0].attributes.trackCount"));
  assert.deepEqual(brokenReport.typeMismatches, [{ path: "$.data[0].id", expected: "string", actual: "number" }]);
  assert.throws(() => assertNoBreakingShapeDrift("test.broken", brokenReport), /Fixture shape drift/);
});

test("runTidalLiveSmoke refreshes expired tokens in memory without writing to configDir and checks fixture shapes", async () => {
  const dir = makeTempConfigDir();
  const initialToken = {
    access_token: "expired-access-token-12345678",
    refresh_token: "valid-refresh-token-12345678",
    expires_at: 1,
  };
  const tokenPath = writeProviderFile(dir, "tidal/token.json", JSON.stringify(initialToken));
  const beforeContent = fs.readFileSync(tokenPath, "utf8");

  const mockFetch: LiveSmokeFetch = async (input) => {
    const url = String(input);
    if (url.includes("/oauth2/token")) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ access_token: "fresh-access-token-987654321", expires_in: 3600 });
        },
        async json() {
          return { access_token: "fresh-access-token-987654321", expires_in: 3600 };
        },
      };
    }
    if (url.includes("/v1/sessions")) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ ...TIDAL_SESSION_RESPONSE_FIXTURE, extraSessionField: "ok" });
        },
        async json() {
          return { ...TIDAL_SESSION_RESPONSE_FIXTURE, extraSessionField: "ok" };
        },
      };
    }
    if (url.includes("openapi.tidal.com/v2/albums")) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(TIDAL_OPENAPI_ALBUMS_RESPONSE_FIXTURE);
        },
        async json() {
          return TIDAL_OPENAPI_ALBUMS_RESPONSE_FIXTURE;
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const secrets = collectCredentialSecrets(dir);
  const { result: outcome } = await captureLogsWithRedactionCheck(secrets, (log) =>
    runTidalLiveSmoke({ configDir: dir, fetchImpl: mockFetch, secrets, log }),
  );

  assert.equal(outcome.status, "passed");
  assert.equal(outcome.requestsUsed, 3);
  assert.equal(fs.readFileSync(tokenPath, "utf8"), beforeContent, "token.json must not be modified");
  assert.equal(outcome.driftReports.length, 2);
});

test("runTidalLiveSmoke reports geo-blocks as skipped (region) and fails on auth errors", async () => {
  const dir = makeTempConfigDir();
  writeProviderFile(dir, "tidal/token.json", JSON.stringify({
    access_token: "live-access-token-12345678",
    refresh_token: "live-refresh-token-12345678",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  }));

  const geoBlockedFetch: LiveSmokeFetch = async () => ({
    ok: false,
    status: 451,
    async text() {
      return JSON.stringify({ userMessage: "Content is not available in your country" });
    },
    async json() {
      return { userMessage: "Content is not available in your country" };
    },
  });
  const skipped = await runTidalLiveSmoke({ configDir: dir, fetchImpl: geoBlockedFetch });
  assert.equal(skipped.status, "skipped-region");
  assert.match(skipped.skipReason ?? "", /skipped \(region\)/);

  const authFailedFetch: LiveSmokeFetch = async () => ({
    ok: false,
    status: 401,
    async text() {
      return JSON.stringify({ error: "invalid_grant", error_description: "token has expired" });
    },
    async json() {
      return { error: "invalid_grant", error_description: "token has expired" };
    },
  });
  await assert.rejects(
    () => runTidalLiveSmoke({ configDir: dir, fetchImpl: authFailedFetch }),
    (error: unknown) => error instanceof LiveSmokeAuthError,
  );
});

test("runDeezerLiveSmoke verifies getUserData USER_ID, UPC album shape, and never overwrites auth.json", async () => {
  const dir = makeTempConfigDir();
  const arl = "f".repeat(192);
  const rotatedArl = "e".repeat(192);
  const authPath = writeProviderFile(dir, "deezer/auth.json", JSON.stringify({ arl }));
  const beforeContent = fs.readFileSync(authPath, "utf8");

  const mockFetch: LiveSmokeFetch = async (input) => {
    const url = String(input);
    if (url.includes("method=deezer.ping")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => `arl=${rotatedArl}; Path=/` },
        async json() {
          return { results: { SESSION: "sid-secret-12345678" } };
        },
      };
    }
    if (url.includes("method=deezer.getUserData")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return DEEZER_GET_USER_DATA_FIXTURE;
        },
      };
    }
    if (url.includes("/album/upc:")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return DEEZER_ALBUM_FIXTURE;
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const secrets = collectCredentialSecrets(dir);
  const { result: outcome } = await captureLogsWithRedactionCheck(secrets, (log) =>
    runDeezerLiveSmoke({ configDir: dir, fetchImpl: mockFetch, secrets, log }),
  );

  assert.equal(outcome.status, "passed");
  assert.equal(outcome.requestsUsed, 3);
  assert.equal(fs.readFileSync(authPath, "utf8"), beforeContent);
});

test("runAppleMusicLiveSmoke checks /v1/me/storefront and UPC catalog lookup against Apple fixtures", async () => {
  const dir = makeTempConfigDir();
  writeProviderFile(dir, "apple-music/token.json", JSON.stringify({
    developer_token: "apple-dev-token-12345678",
    media_user_token: "apple-mut-token-12345678",
    storefront: "nl",
  }));

  const mockFetch: LiveSmokeFetch = async (input) => {
    const url = String(input);
    if (url.includes("/v1/me/storefront")) {
      return { ok: true, status: 200, async json() { return APPLE_STOREFRONT_FIXTURE; } };
    }
    if (url.includes("/v1/catalog/us/albums?filter%5Bupc%5D=")) {
      return { ok: true, status: 200, async json() { return APPLE_ALBUM_FIXTURE; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const secrets = collectCredentialSecrets(dir);
  const { result: outcome } = await captureLogsWithRedactionCheck(secrets, (log) =>
    runAppleMusicLiveSmoke({ configDir: dir, fetchImpl: mockFetch, secrets, log }),
  );

  assert.equal(outcome.status, "passed");
  assert.equal(outcome.requestsUsed, 2);
  assert.equal(outcome.driftReports.length, 2);
});

test("runYouTubeMusicLiveSmoke runs bounded search + album lookup and compares against YouTube fixtures", async () => {
  const dir = makeTempConfigDir();
  writeProviderFile(dir, "youtube-music/browser.json", JSON.stringify({
    Cookie: "SID=youtube-cookie-secret-12345",
    "User-Agent": "Mozilla/5.0",
  }));

  const mockBridge: YtMusicBridge = {
    async request<T = unknown>(operation: string): Promise<T> {
      if (operation === "search") return YOUTUBE_MUSIC_SEARCH_FIXTURE as T;
      if (operation === "get_album") return YOUTUBE_MUSIC_ALBUM_FIXTURE as T;
      throw new Error(`Unexpected op: ${operation}`);
    },
  };

  const secrets = collectCredentialSecrets(dir);
  const { result: outcome } = await captureLogsWithRedactionCheck(secrets, (log) =>
    runYouTubeMusicLiveSmoke({ configDir: dir, ytMusicBridge: mockBridge, secrets, log }),
  );

  assert.equal(outcome.status, "passed");
  assert.equal(outcome.requestsUsed, 2);
  assert.equal(outcome.driftReports.length, 2);
});
