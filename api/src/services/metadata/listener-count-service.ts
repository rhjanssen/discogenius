import { db, withSqliteWriteGate } from "../../database.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { getConfigSection } from "../config/config.js";
import { readListenerCounts } from "./listenbrainz.js";

const ROWS_PER_WRITE = 100;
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
export async function refreshListenerCounts(artistMbid: string | null = null): Promise<void> {
  if (!getConfigSection("metadata").enable_discovery) return;
  const lists = artistMbid ? [LISTS.artists, LISTS.albums, LISTS.songs] : [LISTS.artists, LISTS.albums];
  try {
    for (const { kind, key, table, scope } of lists) {
      const mbids = (db.prepare(`SELECT mbid FROM ${table} WHERE ${scope(artistMbid ? ARTIST : FOLLOWED)}`)
        .pluck().all({ artistMbid }) as string[]).filter(isMusicBrainzMbid);
      // Found outside the write lock: on a cold disk that reads a page per row.
      const changed = db.prepare(`
        SELECT entry.id, answer.value ->> 'total_user_count' AS listeners
        FROM json_each(?) answer
        CROSS JOIN ${table} entry ON entry.mbid = answer.value ->> '${key}'
        WHERE entry.popularity IS NOT (answer.value ->> 'total_user_count')
      `);
      const update = db.prepare(`UPDATE ${table} SET popularity = @listeners WHERE id = @id`);
      for await (const counts of readListenerCounts(kind, mbids)) {
        const rows = changed.all(JSON.stringify(counts));
        for (let start = 0; start < rows.length; start += ROWS_PER_WRITE) {
          const chunk = rows.slice(start, start + ROWS_PER_WRITE);
          await withSqliteWriteGate(() => db.transaction(() => chunk.forEach((row) => update.run(row)))(), "listener-counts");
        }
      }
    }
  } catch (error) {
    console.warn("[ListenBrainz] Listener counts could not be updated:", error instanceof Error ? error.message : error);
  }
}
