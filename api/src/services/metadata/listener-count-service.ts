import { db, withSqliteWriteGate } from "../../database.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { getConfigSection } from "../config/config.js";
import { requestListenBrainz } from "./listenbrainz.js";

const MBIDS_PER_REQUEST = 1000;

const FOLLOWED = "SELECT artist_metadata_id FROM LibraryArtists WHERE policy <> 'none'";
const LISTS = [
  { path: "artist", key: "artist_mbid", table: "ArtistMetadata", scope: `id IN (${FOLLOWED}) AND mbid = COALESCE(?, mbid)` },
  { path: "release-group", key: "release_group_mbid", table: "Albums", scope: `artist_metadata_id IN (${FOLLOWED}) AND artist_mbid = COALESCE(?, artist_mbid)` },
] as const;

/**
 * Popularity of the followed artists and their albums is the number of people
 * on ListenBrainz who played them. When ListenBrainz does not answer, the
 * numbers of last time stay.
 */
export async function refreshListenerCounts(artistMbid: string | null = null): Promise<void> {
  if (!getConfigSection("metadata").enable_discovery) return;
  try {
    for (const { path, key, table, scope } of LISTS) {
      const mbids = (db.prepare(`SELECT mbid FROM ${table} WHERE ${scope}`).pluck().all(artistMbid) as string[]).filter(isMusicBrainzMbid);
      const update = db.prepare(`
        UPDATE ${table} SET popularity = answer.value ->> 'total_user_count'
        FROM json_each(?) answer
        WHERE mbid = answer.value ->> '${key}' AND popularity IS NOT (answer.value ->> 'total_user_count')
      `);
      for (let start = 0; start < mbids.length; start += MBIDS_PER_REQUEST) {
        const answer = await requestListenBrainz(`/1/popularity/${path}`, { [`${key}s`]: mbids.slice(start, start + MBIDS_PER_REQUEST) });
        if (!Array.isArray(answer)) throw new Error("the answer is not a list");
        await withSqliteWriteGate(() => update.run(JSON.stringify(answer)), "listener-counts");
      }
    }
  } catch (error) {
    console.warn("[ListenBrainz] Listener counts could not be updated:", error instanceof Error ? error.message : error);
  }
}
