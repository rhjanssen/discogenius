import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";

/**
 * MBIDs of the albums an artist owns and, when the flag is 1, is credited on.
 * Parameters: artist MBID, flag, artist MBID. One OR over a join of both tables
 * cannot use an index and reads every album in the catalogue. Of Various Artists
 * only the albums in the library count.
 */
export const ARTIST_ALBUM_MBIDS_SQL = `
  SELECT mbid FROM Albums WHERE artist_mbid = ?
    AND (artist_mbid <> '${VARIOUS_ARTISTS_MBID}' OR id IN (SELECT release_group_id FROM LibraryAlbums))
  UNION
  SELECT release_group_mbid FROM ArtistReleaseGroups WHERE ? = 1 AND artist_mbid = ?
    AND artist_mbid <> '${VARIOUS_ARTISTS_MBID}'`;
