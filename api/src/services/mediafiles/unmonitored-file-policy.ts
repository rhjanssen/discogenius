import type Database from "better-sqlite3";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { getConfigSection } from "../config/config.js";
import { loadCoverageUnitsForRecordings, loadDeliveredRecordings } from "../music/coverage-identity-repository.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "../music/provider-track-matcher.js";
import { QualityProfileRepository, type QualityProfilePolicy } from "../music/quality-profile-policy.js";
import { compareAudioFidelity, fidelityClassOf, observedFactsFromFile, type AudioFacts } from "../providers/audio-facts.js";

/**
 * What happens to a library file whose edition is no longer monitored.
 *
 * Curation left that edition because a monitored one has the same music, so
 * this asks the same question with the same answer: recordings in one coverage
 * unit are the same music, and a file holds the recording its provider track
 * delivers.
 * - The monitored edition has it, as good or better: the file is deleted.
 * - The monitored edition lacks it, or has a lesser copy: the file moves there.
 * - No monitored edition has it: the file stays.
 *
 * A user unmonitor deletes that album's mapped files at once. A stale automatic
 * match never justifies a delete or a move, and a file with no edition, release
 * group or canonical release is never touched.
 */

export interface UnmonitoredFileDeleteOptions {
  mode: "coverage" | "immediate";
  libraryIds?: readonly number[];
  releaseGroupIds?: readonly number[];
  editionIds?: readonly number[];
  recordingIds?: readonly number[];
}

export interface UnmonitoredFileDecision {
  id: number;
  filePath: string;
  action: "keep" | "delete" | "move";
  reason: string;
  /** For a move: the track the file is for, and the lesser copy it replaces. */
  trackId?: number;
  replacesFileId?: number | null;
}

interface FileRow {
  id: number;
  file_path: string;
  file_type: string;
  library_id: number | null;
  release_group_id: number | null;
  album_edition_id: number | null;
  recording_id: number | null;
  canonical_release_mbid: string | null;
  track_id: number | null;
  provider_item_id: number | null;
  codec: string | null;
  bit_depth: number | null;
  sample_rate: number | null;
  bitrate: number | null;
  channels: number | null;
  edition_title: string | null;
  album_artist_id: number | null;
}

interface MonitoredTrack {
  album_artist_id: number;
  release_group_id: number;
  library_id: number;
  track_id: number;
  recording_id: number;
  album_edition_id: number;
  edition_title: string;
}

type Placement = Omit<UnmonitoredFileDecision, "id" | "filePath" | "replacesFileId"> & { replaces?: FileRow | null };

const FILE_SQL = `
  SELECT file.id, file.file_path, file.file_type, file.library_id, file.release_group_id, file.album_edition_id,
         COALESCE(file.recording_id, (SELECT id FROM Recordings WHERE mbid = NULLIF(TRIM(file.canonical_recording_mbid), ''))) AS recording_id,
         file.canonical_release_mbid, file.track_id, file.provider_item_id,
         file.codec, file.bit_depth, file.sample_rate, file.bitrate, file.channels,
         edition.title AS edition_title, album.artist_metadata_id AS album_artist_id
  FROM TrackFiles file
  LEFT JOIN AlbumEditions edition ON edition.id = file.album_edition_id
  LEFT JOIN Albums album ON album.id = COALESCE(edition.release_group_id, file.release_group_id)
`;

export function classifyUnmonitoredFiles(
  database: Database.Database,
  fileIds: readonly number[],
  options: UnmonitoredFileDeleteOptions,
): UnmonitoredFileDecision[] {
  if (fileIds.length === 0) return [];
  const releaseGroups = options.releaseGroupIds ? new Set(options.releaseGroupIds) : null;
  const editions = options.editionIds ? new Set(options.editionIds) : null;
  const libraries = options.libraryIds ? new Set(options.libraryIds) : null;
  const rows = (database.prepare(`${FILE_SQL} WHERE file.id IN ${SQL_JSON_LIST} ORDER BY file.id`)
    .all(jsonList(fileIds)) as FileRow[])
    .filter((row) => !libraries || (row.library_id != null && libraries.has(row.library_id)))
    .filter((row) => !releaseGroups || (row.release_group_id != null && releaseGroups.has(row.release_group_id)))
    .filter((row) => !editions || (row.album_edition_id != null && editions.has(row.album_edition_id)));

  const isUnmapped = (row: FileRow) => row.album_edition_id == null && row.release_group_id == null
    && !String(row.canonical_release_mbid || "").trim();
  const music = options.mode === "coverage"
    ? new MonitoredMusic(database, rows.filter((row) => !isUnmapped(row) && row.recording_id != null))
    : null;
  const inScope = music && options.recordingIds
    ? music.filesOfRecordings(options.recordingIds)
    : null;
  const stale = music ? staleEditions(database, rows) : null;

  const decisions: UnmonitoredFileDecision[] = [];
  const decide = (row: FileRow): Placement => {
    if (isUnmapped(row)) return { action: "keep", reason: "unmapped file" };
    if (!music) return { action: "delete", reason: "unmonitored by you" };
    if (row.album_edition_id != null && stale!.has(row.album_edition_id)) return { action: "keep", reason: "stale automatic match" };
    if (row.recording_id == null) return { action: "keep", reason: "no recording identity" };
    return music.place(row);
  };
  const pending = rows.filter((row) => !inScope || inScope.has(row.id));
  // The best copy is placed first, so that a lesser one finds its place taken.
  const bestFirst = () => { if (music) pending.sort((left, right) => compareAudioFidelity(factsOf(right), factsOf(left)) || left.id - right.id); };
  bestFirst();
  for (let row = pending.shift(); row; row = pending.shift()) {
    const { replaces, ...decision } = decide(row);
    decisions.push({ id: row.id, filePath: row.file_path, ...decision, ...(replaces ? { replacesFileId: replaces.id } : {}) });
    // The copy that made room can still fill another track.
    if (replaces) {
      pending.push(replaces);
      bestFirst();
    }
  }
  return decisions;
}

/** The music on monitored editions that some unmonitored files could belong to. */
class MonitoredMusic {
  private readonly unitOf: (row: { recording_id: number | null; provider_item_id: number | null }) => number;
  /** The delivered music, and the tracks the provider track of this file was matched to. */
  private readonly unitsFor: (row: FileRow) => number[];
  private readonly files = new Map<string, FileRow[]>();
  private readonly emptyTracks = new Map<string, MonitoredTrack[]>();
  private readonly profiles = new Map<number, QualityProfilePolicy>();

  constructor(private readonly database: Database.Database, private readonly rows: readonly FileRow[]) {
    const libraryIds = jsonList(distinct(rows.map((row) => row.library_id)));
    // The same music sits on albums of the same artist, or carries the same recording.
    // Two lookups: one OR over both tables reads every monitored track of the library.
    const tracks = database.prepare(`
      WITH candidate(track_id) AS (
        SELECT track.id
        FROM Albums album
        JOIN AlbumEditions edition ON edition.release_group_id = album.id
        JOIN LibraryEditions monitored ON monitored.edition_id = edition.id
        JOIN Tracks track ON track.album_edition_id = edition.id
        WHERE album.artist_metadata_id IN ${SQL_JSON_LIST} AND track.recording_id IS NOT NULL
        UNION
        SELECT id FROM Tracks WHERE recording_id IN ${SQL_JSON_LIST}
      )
      SELECT monitored.library_id, track.id AS track_id, track.recording_id, track.album_edition_id,
             edition.title AS edition_title, album.artist_metadata_id AS album_artist_id, album.id AS release_group_id
      FROM candidate
      JOIN Tracks track ON track.id = candidate.track_id
      JOIN AlbumEditions edition ON edition.id = track.album_edition_id
      JOIN Albums album ON album.id = edition.release_group_id
      JOIN LibraryEditions monitored ON monitored.edition_id = edition.id
      WHERE monitored.library_id IN ${SQL_JSON_LIST}
      ORDER BY monitored.representative DESC, track.id
    `).all(
      jsonList(distinct(rows.map((row) => row.album_artist_id))), jsonList(rows.map((row) => row.recording_id!)), libraryIds,
    ) as MonitoredTrack[];
    const files = database.prepare(`${FILE_SQL}
      JOIN LibraryEditions monitored ON monitored.library_id = file.library_id AND monitored.edition_id = file.album_edition_id
      WHERE file.missing_since IS NULL AND file.library_id IN ${SQL_JSON_LIST}
        AND (file.album_edition_id IN ${SQL_JSON_LIST} OR file.recording_id IN ${SQL_JSON_LIST})
    `).all(
      libraryIds, jsonList(distinct(tracks.map((track) => track.album_edition_id))), jsonList(rows.map((row) => row.recording_id!)),
    ) as FileRow[];

    const accepted = database.prepare(`
      SELECT recording_id FROM ProviderTrackMatches WHERE provider_track_item_id = ? AND match_state = 'accepted'
    `).pluck();
    const matched = new Map([...rows, ...files].flatMap((row) => row.provider_item_id == null ? []
      : [[row.provider_item_id, accepted.all(row.provider_item_id) as number[]] as const]));
    const sources = [...rows, ...files].flatMap((row) => row.provider_item_id == null || row.recording_id == null ? [] :
      [row.recording_id, ...matched.get(row.provider_item_id)!]
        .map((recordingId) => new Map([[recordingId, row.provider_item_id!]])));
    const delivered = loadDeliveredRecordings(database, sources);
    const filtering = getConfigSection("filtering");
    const { unitByRecording } = loadCoverageUnitsForRecordings(database, [
      ...[...rows, ...files, ...tracks].flatMap((row) => row.recording_id ?? []), ...delivered.values(), ...[...matched.values()].flat(),
    ], {
      unsureIsDifferent: true,
      sameSongAcrossReleases: true,
      singleVersionsAreDuplicates: filtering.skip_single_versions === true,
    });
    this.unitOf = (row) => {
      const recordingId = delivered.get(row.provider_item_id ?? 0) ?? row.recording_id!;
      return unitByRecording.get(recordingId) ?? recordingId;
    };
    this.unitsFor = (row) => distinct([
      this.unitOf(row), ...(matched.get(row.provider_item_id ?? 0) ?? []).map((id) => unitByRecording.get(id) ?? id),
    ]);
    for (const file of files) if (file.recording_id != null) this.add(this.files, this.keyOf(file), file);
    const filled = new Set(files.map((file) => `${file.library_id}:${file.track_id}`));
    for (const track of tracks) {
      const key = `${track.library_id}:${unitByRecording.get(track.recording_id) ?? track.recording_id}`;
      const onEdition = this.files.get(key)?.some((file) => file.album_edition_id === track.album_edition_id);
      if (!onEdition && !filled.has(`${track.library_id}:${track.track_id}`)) this.add(this.emptyTracks, key, track);
    }
  }

  /** The files that hold one of these recordings, by whatever name. */
  filesOfRecordings(recordingIds: readonly number[]): Set<number> {
    const wanted = new Set(recordingIds);
    const units = new Set([...this.files.values()].flat()
      .filter((file) => file.recording_id != null && wanted.has(file.recording_id))
      .map((file) => this.unitOf(file)));
    return new Set(this.rows
      .filter((row) => wanted.has(row.recording_id!) || units.has(this.unitOf(row)))
      .map((row) => row.id));
  }

  place(row: FileRow): Placement {
    const key = this.keyOf(row);
    const copies = this.files.get(key) ?? [];
    const canMove = row.file_type === "track" && row.library_id != null && !this.isExcluded(row);
    const better = copies.filter((copy) => this.isBetter(row, copy));
    const lesser = row.track_id == null ? [] : better.filter((copy) => copy.track_id != null);
    const empty = this.unitsFor(row).flatMap((unit) => this.emptyTracks.get(`${row.library_id}:${unit}`) ?? []);
    // Its own album first; a track without a file before one with a lesser copy.
    const [track, copy] = !canMove ? [] : [
      ...empty.map((place) => [place, null] as const),
      ...lesser.map((place) => [place, place] as const),
    ].filter(([place]) => place.album_artist_id === row.album_artist_id)
      .sort(([left], [right]) => Number(right.release_group_id === row.release_group_id) - Number(left.release_group_id === row.release_group_id))[0] ?? [];

    if (track) {
      const moved = { ...row, album_edition_id: track.album_edition_id, track_id: track.track_id, edition_title: track.edition_title, release_group_id: track.release_group_id };
      if (copy) copies[copies.indexOf(copy)] = moved;
      else {
        for (const tracks of this.emptyTracks.values()) if (tracks.includes(track as MonitoredTrack)) tracks.splice(tracks.indexOf(track as MonitoredTrack), 1);
        this.add(this.files, key, moved);
      }
      return {
        action: "move", trackId: track.track_id!, replaces: copy,
        reason: copy ? `better than the copy on ${track.edition_title}` : `${track.edition_title} has no copy yet`,
      };
    }
    if (copies.length === 0) return { action: "keep", reason: "not on a monitored edition" };
    if (row.track_id == null && canMove && better.length === copies.length) return { action: "keep", reason: "better than the monitored copy, track unknown" };
    return { action: "delete", reason: `also on ${copies[0].edition_title}` };
  }

  private add<T>(map: Map<string, T[]>, key: string, value: T): void {
    map.set(key, [...(map.get(key) ?? []), value]);
  }

  private keyOf(row: FileRow): string {
    return `${row.library_id}:${this.unitOf(row)}`;
  }

  /** Better in a way the library's quality profile cares about. */
  private isBetter(row: FileRow, copy: FileRow): boolean {
    const quality = fidelityClassOf(factsOf(copy));
    if (!quality || compareAudioFidelity(factsOf(row), factsOf(copy)) <= 0) return false;
    const profile = this.profileOf(row.library_id!);
    return profile.continueUpgradesAfterCutoff || profile.preferenceOrder.indexOf(quality) > profile.preferenceOrder.indexOf(profile.cutoff);
  }

  private profileOf(libraryId: number): QualityProfilePolicy {
    let profile = this.profiles.get(libraryId);
    if (!profile) {
      const id = this.database.prepare("SELECT quality_profile_id FROM Libraries WHERE id = ?").pluck().get(libraryId) as number;
      profile = new QualityProfileRepository(this.database).get(id);
      this.profiles.set(libraryId, profile);
    }
    return profile;
  }

  /** The user removed this album or edition, so its files are not wanted elsewhere. */
  private isExcluded(row: FileRow): boolean {
    return this.database.prepare(`
      SELECT 1 FROM LibraryUserExclusions
      WHERE library_id = ? AND release_group_id = ? AND (edition_id IS NULL OR edition_id = ?)
    `).get(row.library_id, row.release_group_id, row.album_edition_id) != null;
  }
}

const distinct = (ids: ReadonlyArray<number | null>) => [...new Set(ids)].filter((id): id is number => id != null);

function factsOf(row: FileRow): AudioFacts {
  return observedFactsFromFile({
    codec: row.codec, bit_depth: row.bit_depth, sample_rate: row.sample_rate, bitrate: row.bitrate, channel_count: row.channels,
  });
}

function staleEditions(database: Database.Database, rows: readonly FileRow[]): Set<number> {
  return new Set(database.prepare(`
    SELECT DISTINCT track.album_edition_id
    FROM Tracks track
    JOIN ProviderTrackMatches match ON match.track_id = track.id
     AND match.match_state = 'accepted' AND match.decision_source = 'automatic' AND match.matcher_version < ?
    WHERE track.album_edition_id IN ${SQL_JSON_LIST}
  `).pluck().all(
    PROVIDER_TRACK_MATCHER_VERSION, jsonList(distinct(rows.map((row) => row.album_edition_id))),
  ) as number[]);
}
