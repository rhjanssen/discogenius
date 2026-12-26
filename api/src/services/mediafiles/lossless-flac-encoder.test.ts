import assert from "node:assert/strict";
import { test } from "node:test";
import { isTransientFfprobeError, probeLosslessSource } from "./lossless-flac-encoder.js";
import { isUnrepairableDecodeError } from "./lossless-library-conversion.js";

const ALAC_96_24_STDOUT = JSON.stringify({
  streams: [{
    codec_name: "alac",
    channels: 2,
    sample_rate: "96000",
    bits_per_sample: 24,
    bits_per_raw_sample: "24",
  }],
});

test("probeLosslessSource retries once on timeout and succeeds when the retry probes cleanly", async () => {
  let calls = 0;
  const stream = await probeLosslessSource("/library/Zedd/01 - Spectrum.m4a", {
    retryDelayMs: 0,
    runFfprobe: async () => {
      calls += 1;
      if (calls === 1) {
        const err = Object.assign(new Error("Command failed: ffprobe ..."), {
          killed: true,
          signal: "SIGTERM",
          stderr: "",
        });
        throw err;
      }
      return { stdout: ALAC_96_24_STDOUT, stderr: "" };
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(stream, { codec: "alac", channels: 2, bitsPerSample: 24, sampleRate: 96000 });
});

test("probeLosslessSource retries once on empty or truncated JSON stdout", async () => {
  for (const badStdout of ["", "   \n", '{"streams":[']) {
    let calls = 0;
    const stream = await probeLosslessSource("/library/Zedd/01 - Spectrum.m4a", {
      retryDelayMs: 0,
      runFfprobe: async () => {
        calls += 1;
        return { stdout: calls === 1 ? badStdout : ALAC_96_24_STDOUT, stderr: "" };
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(stream, { codec: "alac", channels: 2, bitsPerSample: 24, sampleRate: 96000 });
  }
});

test("probeLosslessSource retries once on non-zero exit with empty stderr", async () => {
  let calls = 0;
  const stream = await probeLosslessSource("/library/Zedd/01 - Spectrum.m4a", {
    retryDelayMs: 0,
    runFfprobe: async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("Command failed: ffprobe ..."), { code: 1, stderr: "" });
      }
      return { stdout: ALAC_96_24_STDOUT, stderr: "" };
    },
  });
  assert.equal(calls, 2);
  assert.equal(stream?.codec, "alac");
});

test("probeLosslessSource surfaces clear timeout and JSON errors after exhausting retries", async () => {
  let timeoutCalls = 0;
  await assert.rejects(
    probeLosslessSource("/library/Zedd/01 - Spectrum.m4a", {
      retryDelayMs: 0,
      runFfprobe: async () => {
        timeoutCalls += 1;
        throw Object.assign(new Error("Command failed: ffprobe ..."), { killed: true, signal: "SIGTERM", stderr: "" });
      },
    }),
    (error: unknown) => {
      assert.match(String(error), /ffprobe timed out probing 01 - Spectrum\.m4a after 2 attempts/);
      assert.equal(isUnrepairableDecodeError(error), false);
      return true;
    },
  );
  assert.equal(timeoutCalls, 2);

  let sigkillCalls = 0;
  await assert.rejects(
    probeLosslessSource("/library/Zedd/01 - Spectrum.m4a", {
      retryDelayMs: 0,
      runFfprobe: async () => {
        sigkillCalls += 1;
        throw Object.assign(new Error("Command failed: ffprobe ..."), { signal: "SIGKILL", stderr: "" });
      },
    }),
    /ffprobe timed out probing 01 - Spectrum\.m4a after 2 attempts/,
  );
  assert.equal(sigkillCalls, 2);

  let jsonCalls = 0;
  await assert.rejects(
    probeLosslessSource("/library/Zedd/01 - Spectrum.m4a", {
      retryDelayMs: 0,
      runFfprobe: async () => {
        jsonCalls += 1;
        return { stdout: "", stderr: "" };
      },
    }),
    /ffprobe returned empty or truncated JSON for 01 - Spectrum\.m4a after 2 attempts/,
  );
  assert.equal(jsonCalls, 2);
});

test("probeLosslessSource does not retry permanent file or format errors", async () => {
  let missingCalls = 0;
  await assert.rejects(
    probeLosslessSource("/library/Zedd/missing.m4a", {
      retryDelayMs: 0,
      runFfprobe: async () => {
        missingCalls += 1;
        throw Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT", stderr: "" });
      },
    }),
    /ENOENT/,
  );
  assert.equal(missingCalls, 1);

  let corruptCalls = 0;
  await assert.rejects(
    probeLosslessSource("/library/Zedd/corrupt.m4a", {
      retryDelayMs: 0,
      runFfprobe: async () => {
        corruptCalls += 1;
        throw Object.assign(new Error("Command failed: ffprobe"), {
          code: 1,
          stderr: "Invalid data found when processing input\n",
        });
      },
    }),
    /Command failed: ffprobe/,
  );
  assert.equal(corruptCalls, 1);
});

test("isTransientFfprobeError distinguishes load/timeout failures from permanent errors", () => {
  assert.equal(isTransientFfprobeError({ code: "ETIMEDOUT", stderr: "timed out" }), true);
  assert.equal(isTransientFfprobeError({ code: "EAGAIN", stderr: "Resource temporarily unavailable" }), true);
  assert.equal(isTransientFfprobeError({ killed: true, signal: "SIGTERM", stderr: "partial" }), true);
  assert.equal(isTransientFfprobeError(new SyntaxError("Unexpected end of JSON input")), true);
  assert.equal(isTransientFfprobeError({ code: "ENOENT", stderr: "" }), false);
  assert.equal(isTransientFfprobeError({ code: "EACCES", stderr: "" }), false);
  assert.equal(isTransientFfprobeError({ code: 1, stderr: "moov atom not found" }), false);
});
