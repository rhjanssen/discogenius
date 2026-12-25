import { setTimeout as wait } from "node:timers/promises";
import { getDiscogeniusUserAgent } from "../config/user-agent.js";

const LISTENBRAINZ_API = "https://api.listenbrainz.org";
const LISTENBRAINZ_LABS = "https://labs.api.listenbrainz.org";
const REQUEST_TIMEOUT_MS = 10_000;
/** Their rule: never more than one call per second. Faster clients get blocked. */
const CALL_INTERVAL_MS = 1_000;
const MBIDS_PER_REQUEST = 1000;
/** The set of listening sessions ListenBrainz uses on its own artist pages. */
const SIMILAR_ARTISTS_ALGORITHM = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";

let nextCallAt = 0;

async function waitForTurn(): Promise<void> {
  const now = Date.now();
  const turn = Math.max(now, nextCallAt);
  nextCallAt = turn + CALL_INTERVAL_MS;
  await wait(turn - now);
}

/** Ask the public ListenBrainz API; with a body the request is a POST. */
export async function requestListenBrainz(path: string, body?: unknown, host = LISTENBRAINZ_API): Promise<unknown> {
  await waitForTurn();
  const response = await fetch(`${host}${path}`, {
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

type ListenerCount = { artist_mbid?: string; release_group_mbid?: string; recording_mbid?: string; total_user_count: number | null };

/** How many people played each artist, album or song, one batch at a time. */
export async function* readListenerCounts(kind: "artist" | "release-group" | "recording", mbids: string[]): AsyncGenerator<ListenerCount[]> {
  const key = `${kind.replace("-", "_")}_mbids`;
  for (let start = 0; start < mbids.length; start += MBIDS_PER_REQUEST) {
    const answer = await requestListenBrainz(`/1/popularity/${kind}`, { [key]: mbids.slice(start, start + MBIDS_PER_REQUEST) });
    if (!Array.isArray(answer)) throw new Error("the answer is not a list");
    yield answer as ListenerCount[];
  }
}

/** The fields we read of a song in the charts. Everything may be missing: it is their data. */
export type ListenBrainzRecording = {
  recording_mbid?: string | null;
  track_name?: string | null;
  artist_name?: string | null;
  artist_mbids?: string[] | null;
  release_name?: string | null;
  length?: number | null;
  caa_id?: number | null;
  caa_release_mbid?: string | null;
};

export type RadioSong = { recording_mbid?: string | null; similar_artist_mbid?: string | null };

/** One well-known song of each artist near to this one, another choice every time. */
export async function readArtistRadio(artistMbid: string): Promise<RadioSong[]> {
  const answer = await requestListenBrainz(
    `/1/lb-radio/artist/${artistMbid}?mode=easy&max_similar_artists=20&max_recordings_per_artist=1&pop_begin=95&pop_end=100`,
  );
  return Object.values(answer as Record<string, RadioSong[]>).flat();
}

type RecordingMetadata = {
  recording?: { name?: string | null; length?: number | null };
  artist?: { name?: string | null; artists?: Array<{ artist_mbid?: string | null }> };
  release?: { name?: string | null; caa_id?: number | null; caa_release_mbid?: string | null };
};

/** The titles and artists that go with these songs, in the same order. */
export async function readRecordings(mbids: string[]): Promise<ListenBrainzRecording[]> {
  if (!mbids.length) return [];
  const answer = await requestListenBrainz(
    `/1/metadata/recording/?recording_mbids=${mbids.join(",")}&inc=artist%20release`,
  ) as Record<string, RecordingMetadata>;
  return mbids.flatMap((mbid) => {
    const { recording, artist, release } = answer[mbid] ?? {};
    return recording ? [{
      recording_mbid: mbid,
      track_name: recording.name,
      length: recording.length,
      artist_name: artist?.name,
      artist_mbids: artist?.artists?.flatMap(({ artist_mbid }) => artist_mbid ?? []),
      release_name: release?.name,
      caa_id: release?.caa_id,
      caa_release_mbid: release?.caa_release_mbid,
    }] : [];
  });
}

export type SimilarArtist = { artist_mbid?: string | null; name?: string | null; score?: number | null };

/**
 * The 100 artists that people play most in the same sitting as this one. The
 * API takes several artists at once, but then repeats the ones they share and
 * leaves out others: asked about 100 together, it named 19 for each.
 */
export async function readSimilarArtists(mbid: string): Promise<SimilarArtist[]> {
  const answer = await requestListenBrainz("/similar-artists/json", [{ artist_mbids: [mbid], algorithm: SIMILAR_ARTISTS_ALGORITHM }], LISTENBRAINZ_LABS);
  if (!Array.isArray(answer)) throw new Error("the answer is not a list");
  return answer as SimilarArtist[];
}
