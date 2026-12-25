import assert from "node:assert/strict";
import test from "node:test";
import {
  identifyAudioFileByAcoustId,
  verifyAudioFileRecording,
} from "./acoustid-identification-service.js";
import type { AcoustIdRecording } from "./fingerprint.js";

function recording(id: string, durationSeconds: number | null = 180, sources = 1): AcoustIdRecording {
  return { id, title: `Recording ${id}`, durationSeconds, sources };
}

const ids = (candidates: AcoustIdRecording[]) => candidates.map((candidate) => candidate.id);

test("AcoustID identification surfaces multiple valid MusicBrainz Recording candidates", async () => {
  const result = await identifyAudioFileByAcoustId("unknown.flac", {
    dependencies: {
      generateFingerprint: async () => ({ fingerprint: "fingerprint", duration: 180 }),
      lookup: async () => ({
        status: "matched",
        cached: true,
        matches: [{
          id: "acoustid",
          score: 0.97,
          recordings: [recording("recording-one"), recording("recording-two")],
        }],
      }),
    },
  });
  assert.equal(result.status, "ambiguous");
  assert.equal(result.cached, true);
  assert.deepEqual(ids(result.candidates), ["recording-one", "recording-two"]);
});

test("AcoustID identification filters low-score hits and sorts candidates by score descending", async () => {
  const result = await identifyAudioFileByAcoustId("unknown.flac", {
    dependencies: {
      generateFingerprint: async () => ({ fingerprint: "fingerprint", duration: 180 }),
      lookup: async () => ({
        status: "matched",
        cached: false,
        matches: [
          { id: "low", score: 0.2, recordings: [recording("recording-low")] },
          { id: "mid", score: 0.65, recordings: [recording("recording-mid")] },
          { id: "high", score: 0.96, recordings: [recording("recording-high")] },
        ],
      }),
    },
  });
  assert.equal(result.status, "ambiguous");
  assert.deepEqual(ids(result.candidates), ["recording-high", "recording-mid"]);
});

test("AcoustID identification rejects duration mismatches instead of assigning them", async () => {
  const result = await identifyAudioFileByAcoustId("unknown.flac", {
    durationToleranceSeconds: 5,
    dependencies: {
      generateFingerprint: async () => ({ fingerprint: "fingerprint", duration: 180 }),
      lookup: async () => ({
        status: "matched",
        cached: false,
        matches: [{
          id: "acoustid",
          score: 0.99,
          recordings: [recording("wrong-duration", 220)],
        }],
      }),
    },
  });
  assert.equal(result.status, "duration_mismatch");
  assert.deepEqual(ids(result.candidates), []);
  assert.match(result.rejected[0]?.reason || "", /differs by 40s/);
});

test("AcoustID identification keeps no-match and service failures distinct", async () => {
  const dependencies = {
    generateFingerprint: async () => ({ fingerprint: "fingerprint", duration: 180 }),
  };
  const noMatch = await identifyAudioFileByAcoustId("unknown.flac", {
    dependencies: {
      ...dependencies,
      lookup: async () => ({
        status: "no_match",
        cached: false,
        matches: [],
      }),
    },
  });
  const failure = await identifyAudioFileByAcoustId("unknown.flac", {
    dependencies: {
      ...dependencies,
      lookup: async () => ({
        status: "service_error",
        cached: false,
        matches: [],
        error: "rate limited",
      }),
    },
  });
  assert.equal(noMatch.status, "no_match");
  assert.equal(failure.status, "service_error");
  assert.equal(failure.error, "rate limited");
});

test("verifyAudioFileRecording handles match, MusicBrainz merge, confident mismatch, and unverified fallback", async () => {
  const matched = await verifyAudioFileRecording({
    filePath: "track.flac",
    expectedRecordingMbid: "rec-expected",
    expectedTitle: "Expected Song",
    isConfigured: () => true,
    identify: async () => ({
      status: "matched",
      fingerprint: "fp",
      duration: 180,
      cached: false,
      candidates: [recording("rec-expected", 180)],
      rejected: [],
    }),
  });
  assert.equal(matched.status, "verified");
  assert.equal(matched.verified, true);

  // Merged recording: expected MBID redirects to the surviving MBID returned by AcoustID
  const oldMergedUuid = "11111111-1111-4111-8111-111111111111";
  const merged = await verifyAudioFileRecording({
    filePath: "track.flac",
    expectedRecordingMbid: oldMergedUuid,
    expectedTitle: "Expected Song",
    isConfigured: () => true,
    identify: async () => ({
      status: "matched",
      fingerprint: "fp",
      duration: 180,
      cached: false,
      candidates: [recording("rec-surviving", 180)],
      rejected: [],
    }),
    resolveMerged: async (id) => (id === oldMergedUuid ? "rec-surviving" : null),
  });
  assert.equal(merged.status, "verified");
  assert.equal(merged.matchedRecordingId, "rec-surviving");

  // Confident mismatch
  const mismatch = await verifyAudioFileRecording({
    filePath: "track.flac",
    expectedRecordingMbid: "rec-expected",
    expectedTitle: "Expected Song",
    isConfigured: () => true,
    identify: async () => ({
      status: "matched",
      fingerprint: "fp",
      duration: 180,
      cached: false,
      candidates: [{ ...recording("rec-other", 180), title: "Wrong Song" }],
      rejected: [],
    }),
    resolveMerged: async () => null,
  });
  assert.equal(mismatch.status, "mismatch");
  assert.equal(mismatch.verified, false);
  assert.match(mismatch.reason || "", /^Fingerprint matches rec-other \("Wrong Song"\) not rec-expected \("Expected Song"\)$/);

  // No match / API error -> unverified fallback
  const unverified = await verifyAudioFileRecording({
    filePath: "track.flac",
    expectedRecordingMbid: "rec-expected",
    expectedTitle: "Expected Song",
    isConfigured: () => true,
    identify: async () => ({
      status: "service_error",
      fingerprint: "fp",
      duration: 180,
      cached: false,
      candidates: [],
      rejected: [],
      error: "AcoustID returned HTTP 429",
    }),
  });
  assert.equal(unverified.status, "unverified");
  assert.equal(unverified.verified, false);
});

test("a recording AcoustID has no length for still counts, and the one most people sent in comes first", async () => {
  const result = await identifyAudioFileByAcoustId("track.flac", { dependencies: {
    generateFingerprint: async () => ({ duration: 214, fingerprint: "fp" }),
    lookup: async () => ({ status: "matched", cached: false, matches: [{ id: "aid", score: 0.97, recordings: [
      recording("glee-cast", 214, 2), recording("chain-reaction", 236, 1), recording("no-length", null, 3), recording("bastille", 214, 2507),
    ] }] }),
  } });
  assert.deepEqual(ids(result.candidates), ["bastille", "no-length", "glee-cast"]);
});
