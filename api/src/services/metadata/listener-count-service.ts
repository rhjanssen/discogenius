import { db, runGatedChunkedWrite } from "../../database.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { getConfigSection } from "../config/config.js";
import { readListenerCounts } from "./listenbrainz.js";

const ROWS_PER_WRITE = 25;
const FOLLOWED = "SELECT artist_metadata_id FROM LibraryArtists WHERE policy <> 'none'";
const ARTIST = "SELECT id FROM ArtistMetadata WHERE mbid = @artistMbid";
const LISTS = {
  artists: { kind: "artist", key: "artist_mbid", table: "ArtistMetadata", scope: (artists: string) => `id IN (${artists})` },
  albums: { kind: "release-group", key: "release_group_mbid", table: "Albums", scope: (artists: string) => `artist_metadata_id IN (${artists})` },
  songs: {
    kind: "recording", key: "recording_mbid", table: "Recordings",
    scope: (artists: string) => `id IN (SELECT recording_id FROM RecordingArtistCredits WHERE artist_id IN (${artists}))`,
  },
} as const;

/**
 * Popularity is the number of people on ListenBrainz who played it: of one
 * artist with all albums and songs, or else of every followed artist and album.
 * When ListenBrainz does not answer, the numbers of last time stay.
 */
export async function refreshListenerCounts(
  artistMbid: string | null = null,
  options?: { isCancelled?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): Promise<void> {
  if (!getConfigSection("metadata").enable_discovery) return;
  const checkCancelled = () => {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
  };
  const lists = artistMbid ? [LISTS.artists, LISTS.albums, LISTS.songs] : [LISTS.artists, LISTS.albums];
  try {
    for (const { kind, key, table, scope } of lists) {
      checkCancelled();
      if (options?.yieldToEventLoop) await options.yieldToEventLoop();
      const currentByMbid = new Map<string, { id: number; popularity: number | null }>();
      const mbids: string[] = [];
      for (const row of db.prepare(`SELECT id, mbid, popularity FROM ${table} WHERE ${scope(artistMbid ? ARTIST : FOLLOWED)}`)
        .all({ artistMbid }) as Array<{ id: number; mbid: string; popularity: number | null }>) {
        if (!isMusicBrainzMbid(row.mbid)) continue;
        currentByMbid.set(row.mbid, { id: row.id, popularity: row.popularity });
        mbids.push(row.mbid);
      }
      const update = db.prepare(`UPDATE ${table} SET popularity = @listeners WHERE id = @id AND popularity IS NOT @listeners`);
      for await (const counts of readListenerCounts(kind, mbids)) {
        checkCancelled();
        if (options?.yieldToEventLoop) await options.yieldToEventLoop();
        const rows: Array<{ id: number; listeners: number | null }> = [];
        for (const entry of counts) {
          const entryMbid = entry[key];
          const current = entryMbid ? currentByMbid.get(entryMbid) : undefined;
          if (!current) continue;
          const listeners = entry.total_user_count ?? null;
          if (current.popularity !== listeners) {
            rows.push({ id: current.id, listeners });
            current.popularity = listeners;
          }
        }
        if (rows.length > 0) {
          await runGatedChunkedWrite(rows, (row) => {
            update.run(row);
          }, ROWS_PER_WRITE, "listener-counts");
        }
      }
    }
  } catch (error) {
    checkCancelled();
    console.warn("[ListenBrainz] Listener counts could not be updated:", error instanceof Error ? error.message : error);
  }
}
