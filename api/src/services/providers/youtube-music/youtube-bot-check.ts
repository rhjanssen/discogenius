import { YOUTUBE_COOKIES_EXPIRED_MESSAGE } from "../provider-auth-error.js";
import { readProviderAuthPublic, recordProviderAuthOk } from "../provider-auth-state.js";

const PROVIDER = "youtube-music";
/** YouTube usually lifts a bot check by itself. Try one download again after this long. */
export const YOUTUBE_BOT_CHECK_RETRY_MS = 6 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

let releaseLoop: ReturnType<typeof setInterval> | null = null;

/**
 * Lets held YouTube downloads run again once the hold is at least `minimumAgeMs` old.
 * A session that YouTube ended does not come back by waiting; only a new login (0) lifts that hold.
 */
export async function releaseYouTubeBotCheckHold(minimumAgeMs = YOUTUBE_BOT_CHECK_RETRY_MS): Promise<boolean> {
  const auth = readProviderAuthPublic(PROVIDER);
  if (auth?.status !== "needs_reauth" || !auth.since) return false;
  if (minimumAgeMs > 0 && auth.lastError?.includes(YOUTUBE_COOKIES_EXPIRED_MESSAGE)) return false;
  if (Date.now() - Date.parse(auth.since) < minimumAgeMs) return false;
  await recordProviderAuthOk(PROVIDER);
  return true;
}

export function startYouTubeBotCheckReleaseLoop(): void {
  if (releaseLoop) return;
  const tick = () => {
    void releaseYouTubeBotCheckHold().catch((error) => {
      console.error("[YOUTUBE] Could not release the bot-check hold:", error instanceof Error ? error.message : "unknown");
    });
  };
  tick();
  releaseLoop = setInterval(tick, CHECK_INTERVAL_MS);
  releaseLoop.unref();
}
