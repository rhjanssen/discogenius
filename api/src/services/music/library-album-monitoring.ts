import type Database from "better-sqlite3";
import { clearUserExclusions, recordAlbumUserExclusion } from "./library-user-decisions.js";

/**
 * Monitoring an Album in a Library, and which Libraries a command may touch.
 *
 * Two rules live here, because both were previously spread across every caller
 * that happened to write a `LibraryAlbums` row.
 *
 * **Row existence is the state.** `LibraryAlbums` has no `monitored` column.
 * Monitoring inserts the row; unmonitoring deletes it, along with the Editions
 * monitored under it and the Album's lock. A caller cannot leave behind a row
 * that claims to be unmonitored, because there is nothing to claim it with.
 *
 * **A Library is named, never assumed.** Monitoring an Album in Stereo says
 * nothing about Spatial, and the Video Library is not an audio Library at all —
 * it holds canonical video Recordings, which are curated by a different path
 * entirely. Commands therefore state their scope: one Library, or every audio
 * Library on purpose.
 */

/** Which Libraries an Album command applies to. Never implicit. */
export type AlbumLibraryScope =
  | { kind: "library"; libraryId: number }
  /** Every enabled *audio* Library. The Video Library is never included. */
  | { kind: "all-audio-libraries" };

/**
 * A Library is an audio Library unless its quality profile accepts `video`.
 *
 * Reading the profile rather than the Library's name keeps this true for
 * Libraries the user renames or adds; `allowed_source_formats` is already how
 * the rest of the codebase separates spatial Libraries from stereo ones.
 */
export const AUDIO_LIBRARY_PREDICATE = `
  NOT EXISTS (
    SELECT 1
    FROM quality_profiles library_quality_profile
    JOIN json_each(COALESCE(library_quality_profile.allowed_source_formats, '[]')) allowed_format
    WHERE library_quality_profile.id = %ALIAS%.quality_profile_id
      AND allowed_format.value = 'video'
  )
`;

/** The same predicate, bound to a `Libraries` alias in the caller's query. */
export function audioLibraryPredicate(libraryAlias: string): string {
  return AUDIO_LIBRARY_PREDICATE.replaceAll("%ALIAS%", libraryAlias);
}

/** Enabled Library ids the scope resolves to, ascending. */
export function resolveScopedLibraryIds(
  db: Database.Database,
  scope: AlbumLibraryScope,
): number[] {
  if (scope.kind === "library") {
    const row = db.prepare(`
      SELECT library.id
      FROM Libraries library
      WHERE library.id = ? AND library.enabled = 1
    `).get(scope.libraryId) as { id: number } | undefined;
    return row ? [row.id] : [];
  }
  return (db.prepare(`
    SELECT library.id
    FROM Libraries library
    WHERE library.enabled = 1
      AND ${audioLibraryPredicate("library")}
    ORDER BY library.id
  `).all() as Array<{ id: number }>).map((row) => row.id);
}

export interface AlbumMonitoringOptions {
  reason: string;
  /**
   * Automation honours the Album lock; a user action is the reason locks can be
   * changed at all. See `library-album-lock.ts` for the full contract.
   */
  actor: "user" | "automation";
  selectionMode?: "auto" | "manual";
  curationVersion?: number;
}

/**
 * Monitor one Album in the given Libraries. Idempotent.
 *
 * A locked Album is left exactly as it is when automation asks: the lock exists
 * to stop automation reconsidering a decision, and re-asserting the row would
 * overwrite the reason and selection mode the user's choice recorded.
 */
export function monitorAlbumInLibraries(
  db: Database.Database,
  releaseGroupId: number,
  libraryIds: readonly number[],
  options: AlbumMonitoringOptions,
): number {
  if (libraryIds.length === 0) return 0;
  const selectionMode = options.selectionMode
    ?? (options.actor === "user" ? "manual" : "auto");
  // A person pressing monitor is a user decision. Automation must not clear it.
  const locked = options.actor === "user" ? 1 : 0;
  const decision = options.actor === "user" ? "user" : "curation";
  const insert = db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, decision,
      reason, curation_version, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(library_id, release_group_id) DO UPDATE SET
      selection_mode = CASE WHEN ? = 'automation' AND LibraryAlbums.locked = 1
        THEN LibraryAlbums.selection_mode ELSE excluded.selection_mode END,
      locked = CASE WHEN ? = 'automation' AND LibraryAlbums.locked = 1
        THEN LibraryAlbums.locked ELSE excluded.locked END,
      decision = CASE WHEN ? = 'automation' AND LibraryAlbums.locked = 1
        THEN LibraryAlbums.decision ELSE excluded.decision END,
      reason = CASE WHEN ? = 'automation' AND LibraryAlbums.locked = 1
        THEN LibraryAlbums.reason ELSE excluded.reason END,
      curation_version = CASE WHEN ? = 'automation' AND LibraryAlbums.locked = 1
        THEN LibraryAlbums.curation_version ELSE excluded.curation_version END,
      updated_at = CURRENT_TIMESTAMP
  `);
  let changed = 0;
  for (const libraryId of libraryIds) {
    changed += insert.run(
      libraryId,
      releaseGroupId,
      selectionMode,
      locked,
      decision,
      options.reason,
      options.curationVersion ?? 1,
      options.actor,
      options.actor,
      options.actor,
      options.actor,
      options.actor,
    ).changes;
    if (options.actor === "user") {
      clearUserExclusions(db, libraryId, releaseGroupId);
      addArtistOfChosenAlbum(db, libraryId, releaseGroupId);
    }
  }
  return changed;
}

/**
 * Curation and refresh only see artists in the library, so the artist of a
 * chosen album joins too, without being followed.
 */
export function addArtistOfChosenAlbum(db: Database.Database, libraryId: number, releaseGroupId: number): void {
  db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, library_origin, metadata_status)
    SELECT ?, artist.id, 'none', 'album', 'verified'
    FROM Albums album
    JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
    WHERE album.id = ?
    ON CONFLICT(library_id, artist_metadata_id) DO NOTHING
  `).run(libraryId, releaseGroupId);
}

/**
 * What a library wanted because of this artist: their albums and editions, also
 * the chosen ones, and their videos. An album another artist also brings stays.
 * Files are the caller's business.
 */
export function withdrawArtistChoices(
  db: Database.Database,
  artistMetadataId: number,
  libraryIds: readonly number[],
): void {
  const albums = db.prepare(`
    SELECT DISTINCT edition.release_group_id
    FROM LibraryEditionScopes scope
    JOIN LibraryArtists library_artist ON library_artist.id = scope.library_artist_id
    JOIN LibraryEditions library_edition ON library_edition.id = scope.library_edition_id
    JOIN AlbumEditions edition ON edition.id = library_edition.edition_id
    WHERE library_artist.library_id = ? AND library_artist.artist_metadata_id = ?
    UNION
    SELECT chosen.release_group_id
    FROM LibraryAlbums chosen
    JOIN Albums album ON album.id = chosen.release_group_id
    WHERE chosen.library_id = ? AND album.artist_metadata_id = ?
  `).pluck();
  const deleteScopes = db.prepare(`
    DELETE FROM LibraryEditionScopes
    WHERE library_artist_id IN (SELECT id FROM LibraryArtists WHERE library_id = ? AND artist_metadata_id = ?)
  `);
  const broughtByAnother = db.prepare(`
    SELECT 1
    FROM LibraryEditionScopes scope
    JOIN LibraryEditions library_edition ON library_edition.id = scope.library_edition_id
    JOIN AlbumEditions edition ON edition.id = library_edition.edition_id
    WHERE library_edition.library_id = ? AND edition.release_group_id = ?
    LIMIT 1
  `);
  const deleteEditions = db.prepare(`
    DELETE FROM LibraryEditions
    WHERE library_id = ? AND edition_id IN (SELECT id FROM AlbumEditions WHERE release_group_id = ?)
  `);
  const deleteAlbum = db.prepare("DELETE FROM LibraryAlbums WHERE library_id = ? AND release_group_id = ?");
  const deleteVideos = db.prepare(`
    DELETE FROM LibraryVideos
    WHERE library_id = ? AND video_recording_id IN (
      SELECT video.id FROM Recordings video
      JOIN ArtistMetadata artist ON artist.mbid = video.artist_mbid
      WHERE video.is_video = 1 AND artist.id = ?
    )
  `);
  for (const libraryId of libraryIds) {
    const albumIds = albums.all(libraryId, artistMetadataId, libraryId, artistMetadataId) as number[];
    deleteScopes.run(libraryId, artistMetadataId);
    for (const albumId of albumIds) {
      if (broughtByAnother.get(libraryId, albumId)) continue;
      deleteEditions.run(libraryId, albumId);
      deleteAlbum.run(libraryId, albumId);
    }
    deleteVideos.run(libraryId, artistMetadataId);
  }
}

/**
 * An album in `album` whose only reason to be here is an artist the user does
 * not follow (any more): it stays as it is, but nothing is fetched for it.
 */
export function keptOnlySql(album: { libraryId: string; releaseGroupId: string; decision: string }): string {
  return `(${album.decision} <> 'user'
    AND EXISTS (
      SELECT 1 FROM LibraryArtists owner
      JOIN Albums owned ON owned.artist_metadata_id = owner.artist_metadata_id
      WHERE owned.id = ${album.releaseGroupId} AND owner.library_id = ${album.libraryId} AND owner.policy = 'none'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM LibraryEditions brought
      JOIN AlbumEditions brought_edition ON brought_edition.id = brought.edition_id
      JOIN LibraryEditionScopes scope ON scope.library_edition_id = brought.id
      JOIN LibraryArtists follower ON follower.id = scope.library_artist_id
      WHERE brought.library_id = ${album.libraryId}
        AND brought_edition.release_group_id = ${album.releaseGroupId}
        AND follower.policy <> 'none'
    ))`;
}

/**
 * The reverse: an artist who was only here for chosen albums leaves with the
 * last one, unless files of theirs are still there. Call it after pruning files, which skips artists outside the library.
 */
export function removeArtistWithoutChosenAlbum(
  db: Database.Database,
  libraryIds: readonly number[],
  releaseGroupId: number,
): void {
  const remove = db.prepare(`
    DELETE FROM LibraryArtists
    WHERE library_id = ?
      AND library_origin = 'album'
      AND artist_metadata_id = (SELECT artist_metadata_id FROM Albums WHERE id = ?)
      AND NOT EXISTS (
        SELECT 1
        FROM LibraryAlbums chosen
        JOIN Albums album ON album.id = chosen.release_group_id
        WHERE chosen.library_id = LibraryArtists.library_id
          AND album.artist_metadata_id = LibraryArtists.artist_metadata_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM TrackFiles file
        WHERE file.artist_metadata_id = LibraryArtists.artist_metadata_id
          AND file.library_id = LibraryArtists.library_id
      )
  `);
  for (const libraryId of libraryIds) remove.run(libraryId, releaseGroupId);
}

/**
 * Stop monitoring one Album in the given Libraries.
 *
 * The monitored Editions under it go too — an Edition monitored inside an
 * unmonitored Album is the contradiction row-existence semantics exist to
 * prevent. Candidate acquisition plans, canonical metadata, provider matches
 * and files on disk survive unless Settings → Remove unmonitored files is on;
 * that prune is the caller's job after this function returns. Only the
 * statement "this Library wants this Album" is withdrawn here.
 */
export function unmonitorAlbumInLibraries(
  db: Database.Database,
  releaseGroupId: number,
  libraryIds: readonly number[],
  options: Pick<AlbumMonitoringOptions, "actor">,
): number {
  if (libraryIds.length === 0) return 0;
  // Automation may not unmonitor a locked Album; a user may, and the lock is
  // discarded with the row it lived on.
  const lockGuard = options.actor === "automation"
    ? "AND COALESCE((SELECT locked FROM LibraryAlbums WHERE library_id = ? AND release_group_id = ?), 0) = 0"
    : "";
  const deleteEditions = db.prepare(`
    DELETE FROM LibraryEditions
    WHERE library_id = ?
      AND edition_id IN (SELECT id FROM AlbumEditions WHERE release_group_id = ?)
      ${lockGuard}
  `);
  const deleteAlbum = db.prepare(`
    DELETE FROM LibraryAlbums
    WHERE library_id = ? AND release_group_id = ?
      ${options.actor === "automation" ? "AND locked = 0" : ""}
  `);
  let removed = 0;
  for (const libraryId of libraryIds) {
    if (options.actor === "user") {
      // The row is about to disappear. The exclusion is what stops the next
      // curation pass from monitoring the album again.
      recordAlbumUserExclusion(db, libraryId, releaseGroupId);
    }
    if (options.actor === "automation") {
      deleteEditions.run(libraryId, releaseGroupId, libraryId, releaseGroupId);
    } else {
      deleteEditions.run(libraryId, releaseGroupId);
    }
    removed += deleteAlbum.run(libraryId, releaseGroupId).changes;
  }
  return removed;
}

/**
 * Lock an Album against curation in these Libraries, or hand it back. Unlocking
 * also releases the Editions the user chose by hand, so curation may choose
 * again. Returns the number of monitored rows it changed; an unmonitored Album
 * has nothing to protect.
 */
export function setAlbumLockInLibraries(
  db: Database.Database,
  libraryIds: readonly number[],
  releaseGroupId: number,
  locked: boolean,
): number {
  const [mode, decision, reason] = locked ? ["manual", "user", "user"] : ["auto", "curation", "curation"];
  const updateAlbum = db.prepare(`
    UPDATE LibraryAlbums
    SET locked = ?, selection_mode = ?, decision = ?, reason = ?, updated_at = CURRENT_TIMESTAMP
    WHERE library_id = ? AND release_group_id = ?
  `);
  const releaseEditions = db.prepare(`
    UPDATE LibraryEditions
    SET selection_mode = 'auto', decision = 'curation', updated_at = CURRENT_TIMESTAMP
    WHERE library_id = ?
      AND edition_id IN (SELECT id FROM AlbumEditions WHERE release_group_id = ?)
      AND (selection_mode = 'manual' OR decision = 'user')
  `);
  return db.transaction(() => {
    let changed = 0;
    for (const libraryId of libraryIds) {
      changed += updateAlbum.run(Number(locked), mode, decision, reason, libraryId, releaseGroupId).changes;
      if (!locked) releaseEditions.run(libraryId, releaseGroupId);
    }
    return changed;
  })();
}
