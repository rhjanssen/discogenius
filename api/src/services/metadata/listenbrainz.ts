import { setTimeout as wait } from "node:timers/promises";
import { getDiscogeniusUserAgent } from "../config/user-agent.js";

const LISTENBRAINZ_API = "https://api.listenbrainz.org";
const REQUEST_TIMEOUT_MS = 10_000;
/** Their rule: never more than one call per second. Faster clients get blocked. */
const CALL_INTERVAL_MS = 1_000;

let nextCallAt = 0;

async function waitForTurn(): Promise<void> {
  const now = Date.now();
  const turn = Math.max(now, nextCallAt);
  nextCallAt = turn + CALL_INTERVAL_MS;
  await wait(turn - now);
}

/** Ask the public ListenBrainz API; with a body the request is a POST. */
export async function requestListenBrainz(path: string, body?: unknown): Promise<unknown> {
  await waitForTurn();
  const response = await fetch(`${LISTENBRAINZ_API}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": getDiscogeniusUserAgent("discover"),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.headers.get("content-type")?.includes("json")) throw new Error("the answer is a web page, not data");
  return response.json();
}
