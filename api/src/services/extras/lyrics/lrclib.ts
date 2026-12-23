import { getDiscogeniusUserAgent } from "../../config/user-agent.js";
import { titleDistance } from "../../mediafiles/folder-auto-import-plan.js";

/** The open lyrics database. A self-hosted copy works too; empty turns it off. */
const LRCLIB_URL = (process.env.DISCOGENIUS_LRCLIB_URL ?? "https://lrclib.net").trim().replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = 15_000;
/** After a failed request nobody asks again for this long: one outage must not cost a timeout per track. */
const OUTAGE_PAUSE_MS = 5 * 60_000;
/** Same take: LRCLIB itself accepts two seconds. */
const DURATION_TOLERANCE_SECONDS = 2;
const TITLE_DISTANCE = 0.2;

export type LyricsSubject = { artist: string; title: string; durationSeconds: number };

type LrclibTrack = {
  trackName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
};

let pausedUntil = 0;

export const lrclibEnabled = () => LRCLIB_URL !== "";

async function request<T>(endpoint: string, query: Record<string, string>): Promise<T | null> {
  if (Date.now() < pausedUntil) throw new Error("LRCLIB is not answering");
  try {
    const response = await fetch(`${LRCLIB_URL}/api/${endpoint}?${new URLSearchParams(query)}`, {
      headers: { "User-Agent": getDiscogeniusUserAgent("lyrics") },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`LRCLIB answered HTTP ${response.status}`);
    return await response.json() as T;
  } catch (error) {
    pausedUntil = Date.now() + OUTAGE_PAUSE_MS;
    throw error;
  }
}

/**
 * Lyrics by artist, title and length, or null when LRCLIB has none. Throws when
 * it does not answer, so the caller knows this track still has to be asked.
 */
export async function fetchLrclibLyrics(subject: LyricsSubject): Promise<{ text: string; subtitles: string } | null> {
  const names = { artist_name: subject.artist, track_name: subject.title };
  const exact = await request<LrclibTrack>("get", { ...names, duration: String(Math.round(subject.durationSeconds)) });
  // The exact lookup misses "Bastille feat. …"; the search finds it.
  const found = exact ? [exact] : (await request<LrclibTrack[]>("search", names) ?? []).filter((track) =>
    Math.abs((track.duration ?? 0) - subject.durationSeconds) <= DURATION_TOLERANCE_SECONDS
    && titleDistance(track.trackName ?? null, subject.title) <= TITLE_DISTANCE);
  const best = found.find((track) => track.syncedLyrics) ?? found.find((track) => track.plainLyrics);
  return best ? { text: best.plainLyrics ?? "", subtitles: best.syncedLyrics ?? "" } : null;
}
