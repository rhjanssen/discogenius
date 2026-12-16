/**
 * The entitlement is a property of the login, so it is probed once.
 *
 * Google gates YouTube Music's 256 kbps tier behind Premium, and that single
 * bit is the only thing that moves our expectation for a YouTube offer between
 * ~128 and ~256 kbps. Asking per track would be a request per track for
 * something that cannot vary between them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { expectedFactsForProviderTier } from "../audio-facts.js";
import {
  getProviderSessionCapabilities,
  publishProviderSessionCapabilities,
} from "../provider-session-capabilities.js";
import {
  getYouTubeSessionCapabilities,
  invalidateYouTubeSessionCapabilities,
  YOUTUBE_PREMIUM_PROBE_TTL_MS,
  youtubePremiumForExpectations,
} from "./youtube-premium-probe.js";

const at = () => new Date("2026-08-07T00:00:00.000Z");

test("an unauthenticated session is never Premium and is never probed", async () => {
  invalidateYouTubeSessionCapabilities();
  // A binary that does not exist: reaching it at all would throw or hang.
  const capabilities = await getYouTubeSessionCapabilities({
    authenticated: false, binary: "definitely-not-a-real-binary", now: at,
  });
  assert.deepEqual(capabilities, {
    authenticated: false, premium: false, checkedAt: at().toISOString(),
  });
});

test("a probe that cannot run reports unknown rather than throwing", async () => {
  invalidateYouTubeSessionCapabilities();
  const capabilities = await getYouTubeSessionCapabilities({
    authenticated: true, binary: "definitely-not-a-real-binary", now: at,
  });
  assert.equal(capabilities.authenticated, true);
  assert.equal(capabilities.premium, null, "unknown, not false");
});

test("the result is cached for the TTL and invalidated when credentials change", async () => {
  invalidateYouTubeSessionCapabilities();
  const first = await getYouTubeSessionCapabilities({
    authenticated: false, binary: "x", now: at,
  });
  // Within the TTL, a second call returns the cached object without re-probing.
  const withinTtl = await getYouTubeSessionCapabilities({
    authenticated: false,
    binary: "x",
    now: () => new Date(at().getTime() + YOUTUBE_PREMIUM_PROBE_TTL_MS - 1_000),
  });
  assert.equal(withinTtl, first, "same object within TTL, so no second probe ran");

  // Once the TTL expires, the next call re-probes.
  const expired = await getYouTubeSessionCapabilities({
    authenticated: false,
    binary: "x",
    now: () => new Date(at().getTime() + YOUTUBE_PREMIUM_PROBE_TTL_MS + 1_000),
  });
  assert.notEqual(expired, first, "expired TTL forces a fresh probe");

  publishProviderSessionCapabilities("youtube-music", { youtubePremium: true });
  invalidateYouTubeSessionCapabilities();
  assert.equal(getProviderSessionCapabilities("youtube-music").youtubePremium, false);
  const third = await getYouTubeSessionCapabilities({
    authenticated: false, binary: "x", now: at,
  });
  assert.notEqual(third, expired, "invalidation forces a fresh probe");
});

test("probe detects YouTube Premium vs Free from yt-dlp output", async () => {
  invalidateYouTubeSessionCapabilities();
  const premium = await getYouTubeSessionCapabilities({
    authenticated: true,
    binary: process.execPath,
    extraArgs: ["-e", "console.error('[youtube] Detected YouTube Premium subscription'); process.exit(0);", "--"],
    now: at,
  });
  assert.equal(premium.authenticated, true);
  assert.equal(premium.premium, true);

  invalidateYouTubeSessionCapabilities();
  const free = await getYouTubeSessionCapabilities({
    authenticated: true,
    binary: process.execPath,
    extraArgs: ["-e", "console.error('[youtube] Extracting URL'); process.exit(0);", "--"],
    now: at,
  });
  assert.equal(free.authenticated, true);
  assert.equal(free.premium, false);
});

test("an unknown entitlement under-promises rather than over-promises", () => {
  // Being wrong here should cost a pessimistic estimate, not a failed download.
  assert.equal(youtubePremiumForExpectations(null), false);
  assert.equal(
    youtubePremiumForExpectations({ authenticated: true, premium: null, checkedAt: "" }),
    false,
  );
  assert.equal(
    youtubePremiumForExpectations({ authenticated: true, premium: true, checkedAt: "" }),
    true,
  );
});

test("the flag is what moves the expected YouTube bitrate", () => {
  const expectationFor = (premium: boolean) => expectedFactsForProviderTier(
    "youtube-music", "stereo:lossy",
    { youtubePremium: youtubePremiumForExpectations({
      authenticated: true, premium, checkedAt: "",
    }) },
  );
  assert.equal(expectationFor(false)!.bitrateKbps, 128);
  assert.equal(expectationFor(true)!.bitrateKbps, 256);
  // Opus either way: yt-dlp prefers it wherever YouTube offers it.
  assert.equal(expectationFor(false)!.codec, "opus");
  assert.equal(expectationFor(true)!.codec, "opus");
});
