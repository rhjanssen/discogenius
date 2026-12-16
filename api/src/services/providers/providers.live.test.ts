import assert from "node:assert/strict";
import test from "node:test";

import {
  captureLogsWithRedactionCheck,
  collectCredentialSecrets,
  MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER,
  parseLiveSmokeProviders,
  redactSecrets,
  runAppleMusicLiveSmoke,
  runDeezerLiveSmoke,
  runTidalLiveSmoke,
  runYouTubeMusicLiveSmoke,
  type LiveSmokeOutcome,
  type LiveSmokeProviderId,
  type ProviderSmokeRunOptions,
} from "./live-smoke-harness.js";

const selectedProviders = parseLiveSmokeProviders(process.env.PROVIDERS);
const configDir = String(process.env.DISCOGENIUS_CONFIG_DIR ?? "").trim();

const RUNNERS: Record<LiveSmokeProviderId, (options: ProviderSmokeRunOptions) => Promise<LiveSmokeOutcome>> = {
  tidal: runTidalLiveSmoke,
  deezer: runDeezerLiveSmoke,
  "apple-music": runAppleMusicLiveSmoke,
  "youtube-music": runYouTubeMusicLiveSmoke,
};

for (const provider of selectedProviders) {
  test(`live smoke [${provider}]: auth + known album metadata lookup`, async (t) => {
    assert.ok(
      configDir.length > 0,
      "DISCOGENIUS_CONFIG_DIR must point to a directory with materialised provider credentials.",
    );

    const secrets = collectCredentialSecrets(configDir);

    let outcome: LiveSmokeOutcome;
    try {
      const { result } = await captureLogsWithRedactionCheck(secrets, async (log) =>
        RUNNERS[provider]({
          configDir,
          secrets,
          log,
        }),
      );
      outcome = result;
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new Error(redactSecrets(rawMessage, secrets));
    }

    assert.ok(
      outcome.requestsUsed <= MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER,
      `${provider} exceeded request budget: ${outcome.requestsUsed} > ${MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER}`,
    );

    if (outcome.status === "skipped-region") {
      const reason = redactSecrets(outcome.skipReason || "skipped (region)", secrets);
      console.log(`[live-smoke] ${provider}: ${reason}`);
      t.skip(reason);
      return;
    }

    assert.equal(outcome.status, "passed");
    assert.ok(outcome.driftReports.length > 0, `${provider} should compare at least one live response against unit fixtures`);
  });
}
