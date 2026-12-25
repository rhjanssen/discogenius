import type Database from "better-sqlite3";
import type { LidarrTrack } from "../metadata/servarr-metadata.js";
import { AcquisitionPlanRepository } from "../music/acquisition-plan-repository.js";
import { prepareAcquisitionPlanMutation } from "../music/acquisition-plan-ownership.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";

/** Redirects are catalogue identity evidence, never inferred from slots or titles.
 * Validate the full incoming graph before any admitted catalogue write. */
export function collectCatalogRedirects(tracks: readonly LidarrTrack[]): { tracks: Map<string, string>; recordings: Map<string, string> } {
  const result = { tracks: new Map<string, string>(), recordings: new Map<string, string>() };
  const currentTracks = new Set(tracks.map(track => track.Id));
  const currentRecordings = new Set(tracks.map(track => track.RecordingId));
  for (const track of tracks) {
    for (const [field, target, redirects, current] of [
      ['OldIds', track.Id, result.tracks, currentTracks],
      ['OldRecordingIds', track.RecordingId, result.recordings, currentRecordings],
    ] as const) {
      const aliases = track[field];
      if (aliases == null) continue;
      if (!Array.isArray(aliases)) throw new Error(`Invalid catalogue ${field} for ${target}`);
      for (const alias of aliases) {
        if (typeof alias !== 'string' || !alias.trim() || alias !== alias.trim() || current.has(alias))
          throw new Error(`Invalid catalogue ${field} redirect for ${target}`);
        const existing = redirects.get(alias);
        if (existing && existing !== target) throw new Error(`Conflicting catalogue ${field} redirect ${alias}`);
        redirects.set(alias, target);
      }
    }
  }
  return result;
}

/** A catalog position is a mutable fact, never a track identity. */
export function normalizeEditionTracks(releaseMbid: string, tracks: readonly LidarrTrack[]): LidarrTrack[] {
  if (typeof releaseMbid !== "string" || !releaseMbid.trim() || !Array.isArray(tracks)) {
    throw new Error("A complete catalog edition identity and track list are required");
  }
  const byId = new Map<string, LidarrTrack>();
  const byPosition = new Map<string, string>();
  for (const track of tracks) {
    if (!track || typeof track.Id !== "string" || !track.Id.trim()
      || typeof track.RecordingId !== "string" || !track.RecordingId.trim()
      || !Number.isSafeInteger(track.MediumNumber) || track.MediumNumber < 1
      || !Number.isSafeInteger(track.TrackPosition) || track.TrackPosition < 0) {
      throw new Error(`Invalid catalog track identity or position in edition ${releaseMbid}`);
    }
    const previous = byId.get(track.Id);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(track)) {
        throw new Error(`Conflicting catalog occurrences of track ${track.Id} in edition ${releaseMbid}`);
      }
      continue;
    }
    const slot = `${track.MediumNumber}:${track.TrackPosition}`;
    const occupant = byPosition.get(slot);
    if (occupant) throw new Error(`Conflicting catalog tracks ${occupant} and ${track.Id} at ${releaseMbid} ${slot}`);
    byPosition.set(slot, track.Id);
    byId.set(track.Id, track);
  }
  const normalized = [...byId.values()];
  collectCatalogRedirects(normalized);
  return normalized;
}

/** A file, download or waiting request still holds this track or recording. Only its edition waits for a later refresh. */
export class CatalogRowInUseError extends Error {}

/** A changed occurrence MBID may retain its local row only with authoritative
 * aliases, or one unique occurrence of the same canonical recording in the SAME
 * edition before and after. Titles, positions and durations are not identity.
 * When the new occurrence already has a row, the files move to that row. */
export function reconcileEditionTrackIdentities(db: Database.Database, releaseMbid: string, tracks: readonly LidarrTrack[], retainedTrackIds: ReadonlySet<string>): number {
  if (!db.inTransaction) throw new Error('Track identity reconciliation requires an active transaction');
  return db.transaction(() => {
    const existing = db.prepare(`SELECT track.id,track.mbid,track.recording_mbid,recording.id AS recording_id,
      track.recording_id AS original_recording_id,track.album_edition_id FROM Tracks track
      JOIN Recordings recording ON recording.mbid=track.recording_mbid WHERE track.release_mbid=?`).all(releaseMbid) as Array<{id:number;mbid:string;recording_mbid:string;recording_id:number;original_recording_id:number|null;album_edition_id:number}>;
    const aliases = collectCatalogRedirects(tracks).tracks;
    let changed = 0;
    for (const old of existing) {
      if (retainedTrackIds.has(old.mbid)) continue;
      const explicit = aliases.get(old.mbid);
      const sameRecording = tracks.filter(track => track.RecordingId === old.recording_mbid);
      const target = explicit ? tracks.find(track => track.Id === explicit)
        : sameRecording.length === 1 && existing.filter(track => track.recording_mbid === old.recording_mbid && !retainedTrackIds.has(track.mbid)).length === 1 ? sameRecording[0] : undefined;
      if (!target) continue;
      const present = db.prepare(`SELECT id,release_mbid,EXISTS(SELECT 1 FROM TrackFiles WHERE track_id=Tracks.id) AS owned
        FROM Tracks WHERE mbid=?`).get(target.Id) as {id:number;release_mbid:string;owned:number} | undefined;
      if (present && (present.release_mbid !== releaseMbid || present.owned)) continue;
      if (target.RecordingId !== old.recording_mbid) throw new CatalogRowInUseError(`Track redirect ${old.mbid} has a different recording identity`);
      if (old.original_recording_id != null && old.original_recording_id !== old.recording_id) throw new CatalogRowInUseError(`Track ${old.mbid} has conflicting canonical recording identity`);
      const plans = (db.prepare(`SELECT DISTINCT plan_id AS id FROM AcquisitionPlanTracks WHERE track_id=?
        OR provider_track_match_id IN (SELECT id FROM ProviderTrackMatches WHERE track_id=?)`).all(old.id,old.id) as {id:number}[]).map(row=>row.id);
      prepareAcquisitionPlanMutation(db,plans);
      const active = db.prepare(`SELECT id FROM commands WHERE status IN ('queued','started')
        AND name IN ('DownloadAlbum','DownloadTrack','DownloadVideo','ImportDownload')
        AND (json_extract(payload,'$.releaseMbid')=? OR ? IN (SELECT value FROM json_tree(commands.payload) WHERE type='text')
          OR CAST(json_extract(payload,'$.canonicalTrackId') AS TEXT)=?
          OR CAST(json_extract(payload,'$.resolved.canonicalTrackId') AS TEXT)=?) LIMIT 1`)
        .get(releaseMbid,old.mbid,String(old.id),String(old.id));
      if (active) throw new CatalogRowInUseError(`Track ${old.mbid} has an executing media snapshot`);
      const waiting = db.prepare(`SELECT id FROM DownloadQueue WHERE plan_id IS NULL
        AND (json_extract(payload,'$.canonicalTrackMbid')=? OR CAST(json_extract(payload,'$.canonicalTrackId') AS TEXT)=?) LIMIT 1`)
        .get(old.mbid,String(old.id));
      const legacyWaiting = db.prepare(`SELECT id FROM DownloadQueue WHERE plan_id IS NULL
        AND ? IN (SELECT value FROM json_tree(DownloadQueue.payload) WHERE type='text') LIMIT 1`).get(old.mbid);
      if (waiting || legacyWaiting) throw new CatalogRowInUseError(`Track ${old.mbid} has a standalone waiting request`);
      const conflict = db.prepare(`SELECT id FROM TrackFiles WHERE
        (track_id=? AND canonical_track_mbid IS NOT NULL AND canonical_track_mbid NOT IN (?,?))
        OR (canonical_track_mbid=? AND track_id IS NOT NULL AND track_id!=?) LIMIT 1`)
        .get(old.id,old.mbid,target.Id,old.mbid,old.id);
      if (conflict) throw new CatalogRowInUseError(`Track ${old.mbid} has conflicting file identity`);
      const wrongScope = db.prepare(`SELECT id FROM TrackFiles WHERE (track_id=? OR canonical_track_mbid=?) AND (
        (recording_id IS NOT NULL AND recording_id!=?) OR (canonical_recording_mbid IS NOT NULL AND canonical_recording_mbid!=?)
        OR (album_edition_id IS NOT NULL AND album_edition_id!=?)) LIMIT 1`)
        .get(old.id,old.mbid,old.recording_id,old.recording_mbid,old.album_edition_id);
      if (wrongScope) throw new CatalogRowInUseError(`Track ${old.mbid} has conflicting recording or edition file scope`);
      for (const table of ['MetadataFiles','LyricFiles','ExtraFiles']) {
        if (db.prepare(`SELECT id FROM "${table}" WHERE canonical_track_mbid=?
          AND canonical_recording_mbid IS NOT NULL AND canonical_recording_mbid!=? LIMIT 1`).get(old.mbid,old.recording_mbid)) {
          throw new CatalogRowInUseError(`Track ${old.mbid} has conflicting sidecar recording scope`);
        }
      }
      if (!present) db.prepare(`UPDATE Tracks SET mbid=?,recording_id=?,foreign_track_id=CASE WHEN foreign_track_id=? THEN ? ELSE foreign_track_id END,
        updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(target.Id,old.recording_id,old.mbid,target.Id,old.id);
      db.prepare('UPDATE TrackFiles SET track_id=?,canonical_track_mbid=? WHERE track_id=? OR canonical_track_mbid=?').run(present?.id ?? old.id,target.Id,old.id,old.mbid);
      for (const table of ['MetadataFiles','LyricFiles','ExtraFiles']) {
        db.prepare(`UPDATE "${table}" SET canonical_track_mbid=? WHERE canonical_track_mbid=?`).run(target.Id,old.mbid);
      }
      prepareAcquisitionPlanMutation(db,plans);
      for (const id of plans) db.prepare("UPDATE AcquisitionPlans SET state='stale',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
      changed++;
    }
    return changed;
  })();
}

/** MusicBrainz linked a track to another recording. The files and stored matches
 * of that track go along; a file whose recording is still on the edition keeps it,
 * because then the tracks changed places. */
export function followTrackRecordings(db: Database.Database, scope: "track.release_mbid" | "file.artist_metadata_id", value: string | number): number {
  const fileIds = (db.prepare(`UPDATE TrackFiles AS file
    SET recording_id=track.recording_id, canonical_recording_mbid=track.recording_mbid
    FROM Tracks track
    WHERE ${scope}=? AND track.id=file.track_id AND file.file_type='track' AND track.recording_id!=file.recording_id
      AND NOT EXISTS (SELECT 1 FROM Tracks sibling
        WHERE sibling.album_edition_id=track.album_edition_id AND sibling.recording_id=file.recording_id)
    RETURNING id`).all(value) as Array<{ id: number }>).map((row) => row.id);
  if (fileIds.length === 0) return 0;
  for (const table of ['MetadataFiles','LyricFiles','ExtraFiles']) {
    db.prepare(`UPDATE "${table}" SET canonical_recording_mbid=(SELECT canonical_recording_mbid FROM TrackFiles WHERE id=track_file_id)
      WHERE track_file_id IN ${SQL_JSON_LIST} AND canonical_recording_mbid IS NOT NULL`).run(jsonList(fileIds));
  }
  return fileIds.length;
}

/** Which of `mbids` occur as a text value in the JSON payloads of `source`.
 * One pass over the payloads: a pass per track held the write lock for the
 * product of queue length and obsolete tracks. */
function mbidsInPayloads(db: Database.Database, source: string, mbids: string[]): Set<string> {
  if (mbids.length === 0) return new Set();
  const rows = db.prepare(`SELECT DISTINCT entry.value AS mbid
    FROM (SELECT payload FROM ${source}) owner, json_tree(owner.payload) entry
    WHERE entry.type='text' AND entry.value IN ${SQL_JSON_LIST}`).all(jsonList(mbids)) as Array<{ mbid: string }>;
  return new Set(rows.map((row) => row.mbid));
}

/** Free changed positions only within the transaction that writes this edition.
 * Stable MBIDs retain their integer IDs, including moves between editions.
 * Obsolete, unreferenced catalog rows may be replaced; owned identities fail closed.
 * Temporary positions must never be committed or exposed between write chunks. */
export function prepareEditionTrackPositions(db: Database.Database, releaseMbid: string, tracks: readonly LidarrTrack[], retainedTrackIds: ReadonlySet<string> = new Set(tracks.map(track => track.Id))): void {
  if (!db.inTransaction) throw new Error("Edition track reconciliation requires an active transaction");
  const byId = db.prepare("SELECT id, release_mbid, medium_position, position FROM Tracks WHERE mbid=?");
  const bySlot = db.prepare("SELECT id, mbid FROM Tracks WHERE release_mbid=? AND medium_position=? AND position=?");
  const movingIds = new Set<number>();
  const obsolete = new Map<number, string>();
  for (const row of db.prepare("SELECT id, mbid FROM Tracks WHERE release_mbid=?").all(releaseMbid) as Array<{ id: number; mbid: string }>) {
    if (!retainedTrackIds.has(row.mbid)) obsolete.set(row.id, row.mbid);
  }
  for (const track of tracks) {
    const existing = byId.get(track.Id) as { id: number; release_mbid: string; medium_position: number; position: number } | undefined;
    if (existing && (existing.release_mbid !== releaseMbid || existing.medium_position !== track.MediumNumber || existing.position !== track.TrackPosition)) movingIds.add(existing.id);
    const occupant = bySlot.get(releaseMbid, track.MediumNumber, track.TrackPosition) as { id: number; mbid: string } | undefined;
    if (occupant && occupant.mbid !== track.Id && !retainedTrackIds.has(occupant.mbid)) obsolete.set(occupant.id, occupant.mbid);
  }
  const protectedReference = db.prepare(`
    SELECT 'TrackFiles' AS source FROM TrackFiles WHERE track_id=@id
    UNION ALL SELECT 'TrackFiles' FROM TrackFiles WHERE canonical_track_mbid=@mbid
    UNION ALL SELECT 'TrackFiles' FROM TrackFiles
      WHERE track_id IS NULL AND album_edition_id=(SELECT album_edition_id FROM Tracks WHERE id=@id)
        AND recording_id=(SELECT recording_id FROM Tracks WHERE id=@id)
    UNION ALL SELECT 'MetadataFiles' FROM MetadataFiles WHERE canonical_track_mbid=@mbid
    UNION ALL SELECT 'LyricFiles' FROM LyricFiles WHERE canonical_track_mbid=@mbid
    UNION ALL SELECT 'ExtraFiles' FROM ExtraFiles WHERE canonical_track_mbid=@mbid
    LIMIT 1
  `);
  // Inline video placement is a library overlay, not an owned media file.
  // Re-point it onto a retained same-recording track, or detach to separated,
  // so one placement cannot fail the whole artist refresh. Video files stay.
  // ArtistTopTracks / TrackLibraryIndex cascade with the track row.
  releaseObsoleteInlineVideos(db, releaseMbid, obsolete, retainedTrackIds);
  // Validate file ownership before expiring any derived coverage. All changes
  // participate in the same rollback as the edition reconciliation.
  // Credits and the download projection may cascade with an obsolete track.
  const obsoleteMbids = [...obsolete.values()];
  const releaseIsExecuting = obsolete.size > 0 && Boolean(db.prepare(`SELECT 1 FROM commands
    WHERE status IN ('queued','started')
      AND name IN ('DownloadAlbum','DownloadTrack','DownloadVideo','ImportDownload')
      AND json_extract(payload,'$.releaseMbid')=? LIMIT 1`).get(releaseMbid));
  const executing = mbidsInPayloads(db, `commands WHERE status IN ('queued','started')
    AND name IN ('DownloadAlbum','DownloadTrack','DownloadVideo','ImportDownload')`, obsoleteMbids);
  const waiting = mbidsInPayloads(db, "DownloadQueue WHERE plan_id IS NULL AND command_id IS NULL", obsoleteMbids);
  for (const [id, mbid] of obsolete) {
    const reference = protectedReference.get({ id, mbid }) as { source: string } | undefined;
    if (reference) throw new CatalogRowInUseError(`Catalog track conflict in edition ${releaseMbid}: obsolete track ${mbid} is still referenced by ${reference.source}`);
    if (releaseIsExecuting || executing.has(mbid)) throw new CatalogRowInUseError(`Catalog track ${mbid} has an executing media snapshot`);
    if (waiting.has(mbid)) throw new CatalogRowInUseError(`Catalog track ${mbid} has a waiting standalone media request`);
  }
  for (const id of obsolete.keys()) {
    const contradictory = db.prepare(`SELECT match.id FROM ProviderTrackMatches match
      JOIN Tracks track ON track.id=match.track_id
      WHERE track.id=? AND match.recording_id!=track.recording_id LIMIT 1`).get(id);
    if (contradictory) throw new CatalogRowInUseError(`Catalog track ${id} has conflicting provider recording identity`);
    new AcquisitionPlanRepository(db).expireRemovedTrackAssignments(id);
    // Edition occurrence context expires; the provider resource's recording
    // decision and exact source membership remain intact for future matching.
    db.prepare("UPDATE ProviderTrackMatches SET track_id=NULL, updated_at=CURRENT_TIMESTAMP WHERE track_id=?").run(id);
  }
  const remove = db.prepare("DELETE FROM Tracks WHERE id=?");
  for (const id of obsolete.keys()) remove.run(id);
  const stage = db.prepare("UPDATE Tracks SET medium_position=-1, position=-id WHERE id=?");
  for (const id of movingIds) stage.run(id);
}

/** Keep the LibraryVideos monitoring row. Never delete a video file. */
function releaseObsoleteInlineVideos(
  db: Database.Database,
  releaseMbid: string,
  obsolete: ReadonlyMap<number, string>,
  retainedTrackIds: ReadonlySet<string>,
): void {
  const videos = db.prepare(`SELECT id, library_id, placement_library_id, inline_slot FROM LibraryVideos WHERE inline_track_id=?`);
  const replacements = db.prepare(`SELECT id FROM Tracks WHERE release_mbid=? AND recording_id=(SELECT recording_id FROM Tracks WHERE id=?)
    AND mbid IN ${SQL_JSON_LIST} AND id!=?`);
  const slotTaken = db.prepare(`SELECT 1 FROM LibraryVideos WHERE library_id=? AND placement_library_id=? AND inline_track_id=? AND inline_slot=? AND placement_mode='inline' LIMIT 1`);
  const retained = jsonList([...retainedTrackIds]);
  for (const [trackId] of obsolete) {
    for (const row of videos.all(trackId) as Array<{ id: number; library_id: number; placement_library_id: number; inline_slot: string }>) {
      const target = (replacements.all(releaseMbid, trackId, retained, trackId) as Array<{ id: number }>)
        .find((candidate) => !slotTaken.get(row.library_id, row.placement_library_id, candidate.id, row.inline_slot));
      if (target) {
        db.prepare("UPDATE LibraryVideos SET inline_track_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(target.id, row.id);
      } else {
        db.prepare(`UPDATE LibraryVideos SET placement_mode='separated', placement_library_id=NULL, inline_track_id=NULL, inline_slot=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(row.id);
      }
    }
  }
}

/** Editions exchanging stable track identities must commit together. Unrelated
 * editions remain separate admission units, even in a large release group. */
export function groupConnectedEditions<T extends { Id: string; Tracks: readonly LidarrTrack[] }>(db: Database.Database, editions: readonly T[]): T[][] {
  const parents = new Map(editions.map(edition => [edition.Id, edition.Id]));
  const root = (id: string): string => {
    let current = id;
    while (parents.get(current) !== current) current = parents.get(current)!;
    return current;
  };
  const existingEdition = db.prepare("SELECT release_mbid FROM Tracks WHERE mbid=?");
  for (const edition of editions) for (const track of edition.Tracks) {
    const existing = existingEdition.get(track.Id) as { release_mbid: string } | undefined;
    if (existing && parents.has(existing.release_mbid)) parents.set(root(existing.release_mbid), root(edition.Id));
  }
  const groups = new Map<string, T[]>();
  for (const edition of editions) {
    const key = root(edition.Id);
    const group = groups.get(key) ?? [];
    group.push(edition);
    groups.set(key, group);
  }
  return [...groups.values()];
}
