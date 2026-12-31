/**
 * Loading the evidence {@link resolveCoverageUnits} reasons over, for an
 * explicit set of Recordings and nothing else.
 *
 * The predecessor rebuilt the equivalence graph for the entire library — on the
 * measured library, 103,362 Recordings and ~2.8s — on every album page load,
 * every availability call and every curation pass, to answer a question about
 * one Album. Scope is therefore part of the contract here, not an optimisation:
 * a caller states which Recordings the question is about, and adding unrelated
 * Recordings to the database cannot change either the answer or the cost.
 */
import type Database from "better-sqlite3";
import {
  albumNamesOtherPerformance,
  resolveCoverageUnits,
  titleWithVersion,
  type CoverageOptions,
  type CoverageRecording,
  type CoverageUnitResolution,
} from "./coverage-identity.js";
import { parseRecordingIsrcs } from "./recording-coverage-units.js";

interface RecordingRow {
  id: number;
  title: string | null;
  length_ms: number | null;
  disambiguation: string | null;
  isrcs: string | null;
  artists: string;
}

interface ProviderIsrcRow {
  recording_id: number;
  isrc: string | null;
}

interface TrackRow {
  recording_id: number;
  album_edition_id: number;
  length_ms: number | null;
  title: string;
  medium_position: number;
  position: number;
}

/** SQLite caps bound parameters; chunk so a large scope still runs as one pass. */
const CHUNK = 900;

function chunked<T>(values: readonly T[], size = CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

/**
 * Resolve coverage units for exactly `recordingIds`.
 *
 * Provider ISRCs are folded in as catalogue evidence (they are facts about the
 * recording, not a matching decision). Provider track matches are not: one
 * provider track accepted for two recordings does not make them equivalent.
 */
export function loadCoverageUnitsForRecordings(
  db: Database.Database,
  recordingIds: Iterable<number>,
  options: CoverageOptions = {},
): CoverageUnitResolution {
  const ids = [...new Set(
    [...recordingIds].map(Number).filter((id) => Number.isFinite(id) && id > 0),
  )].sort((a, b) => a - b);

  const recordingRows: RecordingRow[] = [];
  const providerIsrcRows: ProviderIsrcRow[] = [];
  const trackRows: TrackRow[] = [];

  for (const chunk of chunked(ids)) {
    const placeholders = chunk.map(() => "?").join(",");

    recordingRows.push(...db.prepare(`
      SELECT id, title, length_ms, disambiguation, isrcs,
        (SELECT json_group_array(artist.name) FROM ArtistMetadata artist WHERE artist.id = Recordings.artist_metadata_id OR artist.id IN (
          SELECT credit.artist_id FROM RecordingArtistCredits credit WHERE credit.recording_id = Recordings.id
        )) AS artists
      FROM Recordings
      WHERE id IN (${placeholders})
    `).all(...chunk) as RecordingRow[]);

    providerIsrcRows.push(...db.prepare(`
      SELECT track_match.recording_id, provider_item.isrc
      FROM ProviderTrackMatches track_match
      JOIN ProviderItems provider_item
        ON provider_item.id = track_match.provider_track_item_id
      WHERE track_match.match_state = 'accepted'
        AND track_match.recording_id IN (${placeholders})
        AND provider_item.isrc IS NOT NULL
        AND TRIM(provider_item.isrc) != ''
    `).all(...chunk) as ProviderIsrcRow[]);

    // The lengths each Recording actually appears at on Tracks. A Recording
    // carries one stamped length and MusicBrainz reuses it across releases that
    // run to different lengths, so the stamped number can describe a release
    // other than the one being curated. See CoverageRecording.observedLengthsMs.
    // The edition is there because an album is evidence too.
    trackRows.push(...db.prepare(`
      SELECT recording_id, album_edition_id, length_ms, title, medium_position, position
      FROM Tracks
      WHERE recording_id IN (${placeholders})
    `).all(...chunk) as TrackRow[]);
  }

  const isrcsByRecording = new Map<number, Set<string>>();
  const addIsrc = (recordingId: number, raw: string | null | undefined) => {
    for (const isrc of parseRecordingIsrcs(raw)) {
      const set = isrcsByRecording.get(recordingId) ?? new Set<string>();
      set.add(isrc);
      isrcsByRecording.set(recordingId, set);
    }
  };
  for (const row of recordingRows) addIsrc(row.id, row.isrcs);
  for (const row of providerIsrcRows) addIsrc(row.recording_id, row.isrc);

  const albumByEdition = new Map<number, number>();
  const kindByEdition = new Map<number, NonNullable<CoverageRecording["foundOn"]>>();
  for (const chunk of chunked([...new Set(trackRows.map((row) => row.album_edition_id))])) {
    for (const row of db.prepare(`
      SELECT edition.id, edition.release_group_id, album.title, album.primary_type, COALESCE(album.secondary_types, '') AS secondary_types
      FROM AlbumEditions edition
      JOIN Albums album ON album.id = edition.release_group_id
      WHERE edition.id IN (${chunk.map(() => "?").join(",")})
    `).all(...chunk) as Array<{ id: number; release_group_id: number; title: string; primary_type: string | null; secondary_types: string }>) {
      if (row.primary_type !== "Single") albumByEdition.set(row.id, row.release_group_id);
      const isCollection = /"(?:Compilation|DJ-mix|Mixtape\/Street)"/.test(row.secondary_types);
      kindByEdition.set(row.id, row.secondary_types.includes('"Live"') || (isCollection && albumNamesOtherPerformance(row.title)) ? "live album"
        : isCollection ? "compilation" : "own release");
    }
  }

  const occurrences = new Map<number, { lengths: Set<number>; editions: Set<number>; albums: Set<number>; places: Set<string>; titles: Set<string> }>();
  for (const row of trackRows) {
    const seen = occurrences.get(row.recording_id) ?? { lengths: new Set(), editions: new Set(), albums: new Set(), places: new Set(), titles: new Set() };
    occurrences.set(row.recording_id, seen);
    if (row.length_ms != null && row.length_ms > 0) seen.lengths.add(Number(row.length_ms));
    seen.editions.add(row.album_edition_id);
    seen.titles.add(row.title);
    const album = albumByEdition.get(row.album_edition_id);
    if (album == null) continue;
    seen.albums.add(album);
    seen.places.add(`${album} disc ${row.medium_position} track ${row.position}`);
  }

  const foundOn = (recordingId: number): CoverageRecording["foundOn"] => {
    const kinds = new Set([...occurrences.get(recordingId)?.editions ?? []].map((edition) => kindByEdition.get(edition)));
    return (["own release", "live album", "compilation"] as const).find((kind) => kinds.has(kind));
  };

  const recordings: CoverageRecording[] = recordingRows.map((row) => ({
    recordingId: row.id,
    title: titleWithVersion(row.title ?? "", row.disambiguation, [...occurrences.get(row.id)?.titles ?? []]),
    trackTitles: [...occurrences.get(row.id)?.titles ?? []],
    lengthMs: row.length_ms,
    observedLengthsMs: [...occurrences.get(row.id)?.lengths ?? []],
    editionIds: [...occurrences.get(row.id)?.editions ?? []],
    albumIds: [...occurrences.get(row.id)?.albums ?? []],
    albumPlaces: [...occurrences.get(row.id)?.places ?? []],
    foundOn: foundOn(row.id),
    artists: JSON.parse(row.artists) as string[],
    // MusicBrainz keeps titles clean and puts "live" / "dolby atmos mix" in the
    // comment, so without this a live take and the studio one are one title at
    // one length — a false merge, which silently drops wanted content.
    disambiguation: row.disambiguation,
    isrcs: [...(isrcsByRecording.get(row.id) ?? [])],
  }));

  return resolveCoverageUnits(recordings, options);
}

/**
 * For every provider track that more than one recording would be downloaded
 * from, or that is much shorter or longer than its recording: the recording it
 * actually is, by closest length. One that fits no recording stays with its own.
 *
 * Matching tolerates a wrong length when the title agrees, so the 6:38 stream of
 * "Skateaway" is accepted for both the 6:40 album version and the 6:19 edit. The
 * file that arrives is the same one either way. A remix of 2:54 is likewise
 * accepted for the extended remix of 3:39, but it brings only the remix.
 */
export function loadDeliveredRecordings(
  db: Database.Database,
  sourceItemsByRecording: Iterable<ReadonlyMap<number, number>>,
): Map<number, number> {
  const recordingsByItem = new Map<number, Set<number>>();
  for (const sources of sourceItemsByRecording) {
    for (const [recordingId, itemId] of sources) {
      const recordings = recordingsByItem.get(itemId) ?? new Set<number>();
      recordings.add(recordingId);
      recordingsByItem.set(itemId, recordings);
    }
  }
  const itemLength = db.prepare("SELECT duration_ms FROM ProviderItems WHERE id = ?").pluck();
  const acceptedFor = db.prepare(`
    SELECT recording_id FROM ProviderTrackMatches
    WHERE provider_track_item_id = ? AND match_state = 'accepted' AND recording_id IS NOT NULL
  `).pluck();
  // The stored recording length can come from another release than its tracks.
  const distanceTo = db.prepare(`
    SELECT MIN(ABS(length_ms - @itemMs)) FROM (
      SELECT length_ms FROM Recordings WHERE id = @recordingId
      UNION ALL SELECT length_ms FROM Tracks WHERE recording_id = @recordingId
    ) WHERE length_ms > 0
  `).pluck();
  const distance = (itemMs: number, recordingId: number) =>
    (itemMs > 0 ? distanceTo.get({ itemMs, recordingId }) as number | null : null) ?? Number.POSITIVE_INFINITY;
  const delivered = new Map<number, number>();
  for (const [itemId, recordings] of recordingsByItem) {
    const itemMs = Number(itemLength.get(itemId) ?? 0);
    const tolerance = Math.max(10_000, itemMs * 0.05);
    if (recordings.size < 2) {
      const off = distance(itemMs, [...recordings][0]);
      if (off <= tolerance || off === Number.POSITIVE_INFINITY) continue;
      for (const recordingId of acceptedFor.all(itemId) as number[]) {
        if (distance(itemMs, recordingId) <= tolerance) recordings.add(recordingId);
      }
      if (recordings.size < 2) continue;
    }
    const ranked = [...recordings].map((recordingId) => ({
      recordingId,
      distance: distance(itemMs, recordingId),
    })).sort((left, right) =>
      left.distance === right.distance
        ? left.recordingId - right.recordingId
        : left.distance - right.distance);
    delivered.set(itemId, ranked[0].recordingId);
  }
  return delivered;
}
