import assert from "node:assert/strict";
import test from "node:test";
import { libraryByteStreamPlan, materializeSegmentedPlayback, parsePlaybackRange } from "./segmented-playback-cache.js";

test("materializeSegmentedPlayback fetches a DASH preview once and reuses the cached buffer", async () => {
  const previousFetch = global.fetch;
  const requestedUrls: string[] = [];
  try {
    global.fetch = (async (url: string) => {
      requestedUrls.push(url);
      return new Response(url.endsWith("one") ? "first-" : "second");
    }) as typeof fetch;

    const first = await materializeSegmentedPlayback("track-1", ["https://cdn.test/one", "https://cdn.test/two"]);
    const second = await materializeSegmentedPlayback("track-1", ["https://cdn.test/one", "https://cdn.test/two"]);

    assert.equal(first.toString(), "first-second");
    assert.equal(second.toString(), "first-second");
    assert.deepEqual(requestedUrls, ["https://cdn.test/one", "https://cdn.test/two"]);
  } finally {
    global.fetch = previousFetch;
  }
});

test("parsePlaybackRange accepts open, closed, and suffix byte ranges", () => {
  assert.deepEqual(parsePlaybackRange(undefined, 100), null);
  assert.deepEqual(parsePlaybackRange("bytes=10-19", 100), { start: 10, end: 19 });
  assert.deepEqual(parsePlaybackRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parsePlaybackRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.throws(() => parsePlaybackRange("bytes=100-", 100), /Invalid byte range/);
});

test("parsePlaybackRange rejects malformed Range grammar", () => {
  assert.throws(() => parsePlaybackRange("bytes=abc-def", 100), /Invalid byte range/);
  assert.throws(() => parsePlaybackRange("bytes=-", 100), /Invalid byte range/);
  assert.throws(() => parsePlaybackRange("bytes=10-3", 100), /Invalid byte range/);
  assert.throws(() => parsePlaybackRange("items=0-10", 100), /Invalid byte range/);
});

test("libraryByteStreamPlan serves the whole file or a Range without buffering", () => {
  const full = libraryByteStreamPlan(1000, undefined, "audio/flac");
  assert.equal(full.status, 200);
  assert.equal(full.start, 0);
  assert.equal(full.end, 999);
  assert.equal(full.headers["Accept-Ranges"], "bytes");
  assert.equal(full.headers["Content-Length"], 1000);

  const ranged = libraryByteStreamPlan(1000, "bytes=0-1023", "audio/flac");
  assert.equal(ranged.status, 206);
  assert.equal(ranged.start, 0);
  assert.equal(ranged.end, 999);
  assert.equal(ranged.headers["Content-Range"], "bytes 0-999/1000");
  assert.equal(ranged.headers["Content-Length"], 1000);

  const mid = libraryByteStreamPlan(1000, "bytes=100-199", "audio/mp4");
  assert.equal(mid.status, 206);
  assert.equal(mid.start, 100);
  assert.equal(mid.end, 199);
  assert.equal(mid.headers["Content-Length"], 100);
});

test("libraryByteStreamPlan rejects a range past the end of the file", () => {
  const empty = libraryByteStreamPlan(0, "bytes=0-10", "audio/flac");
  assert.equal(empty.status, 416);
  assert.equal(empty.headers["Content-Range"], "bytes */0");
  assert.equal(empty.start, undefined);

  const invalid = libraryByteStreamPlan(100, "bytes=100-199", "audio/flac");
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers["Content-Range"], "bytes */100");
});
