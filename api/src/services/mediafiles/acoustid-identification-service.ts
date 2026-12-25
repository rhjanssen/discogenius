import {
  generateFingerprint,
  isAcoustIdConfigured,
  lookupAcoustIdDetailed,
  resolveMergedRecording,
  type AcoustIdLookupOutcome,
  type AcoustIdRecording,
} from "./fingerprint.js";

export type AcoustIdIdentificationStatus =
  | "matched"
  | "ambiguous"
  | "no_match"
  | "duration_mismatch"
  | "missing_client"
  | "invalid_input"
  | "service_error"
  | "fingerprint_error";

export type AcoustIdIdentificationResult = {
  status: AcoustIdIdentificationStatus;
  fingerprint: string | null;
  duration: number | null;
  cached: boolean;
  /** The best match first. */
  candidates: AcoustIdRecording[];
  rejected: Array<{ recordingId: string; reason: string }>;
  error?: string;
};

type Dependencies = {
  generateFingerprint: typeof generateFingerprint;
  lookup: (fingerprint: string, duration: number) => Promise<AcoustIdLookupOutcome>;
};

const DEFAULT_MIN_ACOUSTID_SCORE = 0.5;

export type AcoustIdIdentificationOptions = {
  durationToleranceSeconds?: number;
  minScore?: number;
  dependencies?: Partial<Dependencies>;
};

function emptyResult(
  status: AcoustIdIdentificationStatus,
  overrides: Partial<AcoustIdIdentificationResult> = {},
): AcoustIdIdentificationResult {
  return {
    status,
    fingerprint: null,
    duration: null,
    cached: false,
    candidates: [],
    rejected: [],
    ...overrides,
  };
}

/**
 * Identify an unknown audio file without consulting any streaming provider.
 * AcoustID supplies MusicBrainz Recording candidates; edition/track assignment
 * remains a separate canonical-catalog decision.
 */
export async function identifyAudioFileByAcoustId(
  filePath: string,
  options: AcoustIdIdentificationOptions = {},
): Promise<AcoustIdIdentificationResult> {
  const dependencies: Dependencies = {
    generateFingerprint,
    lookup: async (fingerprint, duration) =>
      lookupAcoustIdDetailed({ fingerprint, duration }),
    ...options.dependencies,
  };

  let fingerprintResult: { duration: number; fingerprint: string };
  try {
    fingerprintResult = await dependencies.generateFingerprint(filePath);
  } catch (error) {
    return emptyResult("fingerprint_error", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const lookup = await dependencies.lookup(
    fingerprintResult.fingerprint,
    fingerprintResult.duration,
  );
  if (lookup.status !== "matched") {
    return emptyResult(lookup.status, {
      fingerprint: fingerprintResult.fingerprint,
      duration: fingerprintResult.duration,
      cached: lookup.cached,
      error: lookup.error,
    });
  }

  const minScore = options.minScore ?? DEFAULT_MIN_ACOUSTID_SCORE;
  const evidence = new Map<string, { recording: AcoustIdRecording; score: number }>();
  for (const match of lookup.matches) {
    const score = match.score ?? 0;
    if (score < minScore) continue;
    for (const recording of match.recordings) {
      const current = evidence.get(recording.id);
      if (!current || score > current.score || (score === current.score && recording.sources > current.recording.sources)) {
        evidence.set(recording.id, { recording, score });
      }
    }
  }

  const tolerance = Math.max(0, options.durationToleranceSeconds ?? 5);
  const rejected: Array<{ recordingId: string; reason: string }> = [];
  const candidates = [...evidence.values()]
    .sort((left, right) => right.score - left.score || right.recording.sources - left.recording.sources)
    .map(({ recording }) => recording)
    .filter(({ id, durationSeconds }) => {
      const difference = durationSeconds == null ? 0 : Math.abs(durationSeconds - fingerprintResult.duration);
      if (difference <= tolerance) return true;
      rejected.push({ recordingId: id, reason: `Duration differs by ${difference}s (maximum ${tolerance}s)` });
      return false;
    });
  const base = {
    fingerprint: fingerprintResult.fingerprint,
    duration: fingerprintResult.duration,
    cached: lookup.cached,
    candidates,
    rejected,
  };
  if (candidates.length === 1) return emptyResult("matched", base);
  if (candidates.length > 1) return emptyResult("ambiguous", base);
  if (rejected.length > 0) {
    return emptyResult("duration_mismatch", base);
  }
  return emptyResult("no_match", base);
}

export type RecordingVerificationStatus = "verified" | "mismatch" | "unverified";

export interface RecordingVerificationResult {
  status: RecordingVerificationStatus;
  verified: boolean;
  reason: string | null;
  matchedRecordingId: string | null;
  detectedRecordingIds: string[];
  detectedLabel: string | null;
  expectedLabel: string;
}

export interface VerifyAudioFileRecordingParams {
  filePath: string;
  expectedRecordingMbid: string | null | undefined;
  expectedTitle?: string | null;
  knownMergedFromMbids?: readonly string[];
  identify?: (
    filePath: string,
    options?: AcoustIdIdentificationOptions,
  ) => Promise<AcoustIdIdentificationResult>;
  resolveMerged?: typeof resolveMergedRecording;
  isConfigured?: () => boolean;
}

function formatRecordingLabel(mbid: string, title?: string | null): string {
  const cleanTitle = String(title || "").trim();
  return cleanTitle ? `${mbid} ("${cleanTitle}")` : mbid;
}

/**
 * Fingerprint an audio file via AcoustID and verify whether it matches the
 * expected canonical MusicBrainz recording (including merged recordings).
 *
 * - Confident match -> "verified"
 * - Confident mismatch -> "mismatch" with `Fingerprint matches <recording> not <expected>`
 * - Missing key, no AcoustID result, rate limit, or error -> "unverified" (falls back)
 */
export async function verifyAudioFileRecording(
  params: VerifyAudioFileRecordingParams,
): Promise<RecordingVerificationResult> {
  const rawExpected = String(params.expectedRecordingMbid || "").trim();
  const expectedLower = rawExpected.toLowerCase();
  const expectedLabel = formatRecordingLabel(rawExpected || "unknown", params.expectedTitle);

  if (!expectedLower) {
    return {
      status: "unverified",
      verified: false,
      reason: "Expected recording MBID is missing",
      matchedRecordingId: null,
      detectedRecordingIds: [],
      detectedLabel: null,
      expectedLabel,
    };
  }

  const configured = params.isConfigured
    ? params.isConfigured()
    : (params.identify ? true : isAcoustIdConfigured());
  if (!configured) {
    return {
      status: "unverified",
      verified: false,
      reason: "AcoustID API key is not configured",
      matchedRecordingId: null,
      detectedRecordingIds: [],
      detectedLabel: null,
      expectedLabel,
    };
  }

  const identify = params.identify ?? identifyAudioFileByAcoustId;
  const resolveMerged = params.resolveMerged ?? resolveMergedRecording;

  let result: AcoustIdIdentificationResult;
  try {
    result = await identify(params.filePath);
  } catch (error) {
    return {
      status: "unverified",
      verified: false,
      reason: error instanceof Error ? error.message : String(error),
      matchedRecordingId: null,
      detectedRecordingIds: [],
      detectedLabel: null,
      expectedLabel,
    };
  }

  if (result.status !== "matched" && result.status !== "ambiguous") {
    return {
      status: "unverified",
      verified: false,
      reason: result.error || result.status,
      matchedRecordingId: null,
      detectedRecordingIds: [],
      detectedLabel: null,
      expectedLabel,
    };
  }

  const detectedIds = result.candidates.map((candidate) => candidate.id);
  if (detectedIds.length === 0) {
    return {
      status: "unverified",
      verified: false,
      reason: "AcoustID returned no recording candidates",
      matchedRecordingId: null,
      detectedRecordingIds: [],
      detectedLabel: null,
      expectedLabel,
    };
  }

  const mergedSet = new Set(
    (params.knownMergedFromMbids ?? [])
      .map((id) => String(id || "").trim().toLowerCase())
      .filter(Boolean),
  );
  mergedSet.add(expectedLower);

  const directMatch = detectedIds.find((id) => mergedSet.has(id.toLowerCase()));
  if (directMatch) {
    return {
      status: "verified",
      verified: true,
      reason: null,
      matchedRecordingId: directMatch,
      detectedRecordingIds: detectedIds,
      detectedLabel: null,
      expectedLabel,
    };
  }

  // Check whether MusicBrainz merged the expected recording into one of the detected recordings.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawExpected)) {
    const resolved = (await resolveMerged(rawExpected))?.toLowerCase();
    const mergedMatch = detectedIds.find((id) => id.toLowerCase() === resolved);
    if (mergedMatch) {
      return {
        status: "verified",
        verified: true,
        reason: null,
        matchedRecordingId: mergedMatch,
        detectedRecordingIds: detectedIds,
        detectedLabel: null,
        expectedLabel,
      };
    }
  }

  const detectedLabel = formatRecordingLabel(result.candidates[0].id, result.candidates[0].title);

  return {
    status: "mismatch",
    verified: false,
    reason: `Fingerprint matches ${detectedLabel} not ${expectedLabel}`,
    matchedRecordingId: null,
    detectedRecordingIds: detectedIds,
    detectedLabel,
    expectedLabel,
  };
}
