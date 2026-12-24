import type Database from "better-sqlite3";

/**
 * A karaoke, tribute or cover version by somebody else never stands in for the
 * real song. A cover or tribute the artist made is a release like any other,
 * and a karaoke release belongs to the karaoke edition.
 */

const MARKERS = [
  { name: "karaoke", pattern: /\bkaraoke\b/, own: /\bkaraoke\b/ },
  { name: "in the style of", pattern: /\bin the style of\b/, own: /\bin the style of\b/ },
  { name: "originally performed by", pattern: /\boriginally (?:performed )?by\b/, own: /\boriginally (?:performed )?by\b/ },
  { name: "cover version", pattern: /\bcover version\b/, own: /\bcover version\b/ },
  // "Song (Tribute to X)", "Song - Tribute to X", "Song (X Tribute)", "Tribute to X".
  // Not "An Album: A Tribute to X", which is how an artist names a tribute of their own.
  { name: "tribute", pattern: /^(?:an? )?tribute to\b|[([][^)\]]*\btribute(?: to\b|\s*[)\]])|\s[-–—]\s.*\btribute to\b/, own: /\btribute\b/ },
] as const;

/** One word of every marker, for a first pick in SQL. */
const MARKER_WORDS_SQL = ["karaoke", "in the style of", "originally", "cover version", "tribute"]
  .map((word) => `(item.title || ' ' || COALESCE(item.version, '')) LIKE '%${word}%'`)
  .join(" OR ");

interface ProviderReleaseNames {
  title?: string | null;
  version?: string | null;
  artistCredit?: string | null;
  label?: string | null;
}

interface CanonicalRelease {
  title?: string | null;
  artist?: string | null;
  trackTitles?: readonly string[];
}

function derivativeMarker(release: ProviderReleaseNames, canonical: CanonicalRelease): string | null {
  const canonicalTitle = String(canonical.title || "").toLowerCase();
  const artist = String(canonical.artist || "").toLowerCase();
  const credit = String(release.artistCredit || "").toLowerCase();
  const title = `${release.title || ""} ${release.version || ""}`.toLowerCase();
  const texts = [release.title, release.version, release.artistCredit, release.label]
    .map((text) => String(text || "").trim().toLowerCase());
  const byTheArtist = artist !== "" && (credit === ""
    ? !title.includes(artist)
    : credit.includes(artist) && !/\b(?:tribute|karaoke|originally)\b/.test(credit));
  const karaokeEdition = (canonical.trackTitles?.length ?? 0) > 0
    && canonical.trackTitles!.every((track) => /\bkaraoke\b/i.test(track));

  for (const marker of MARKERS) {
    if (marker.own.test(canonicalTitle)) continue;
    if (marker.name === "karaoke" ? karaokeEdition : byTheArtist) continue;
    if (texts.some((text) => marker.pattern.test(text))) return marker.name;
  }
  const honoursThisArtist = artist !== "" && !byTheArtist && !/\btribute\b/.test(canonicalTitle)
    && title.split(/\btribute to\b/).slice(1).some((rest) => rest.includes(artist));
  return honoursThisArtist ? "tribute" : null;
}

/** Whether a provider release is somebody else's version of this canonical release. */
export function isDerivativeProviderRelease(release: ProviderReleaseNames, canonical: CanonicalRelease = {}): boolean {
  return derivativeMarker(release, canonical) !== null;
}

/** Both sides of the comparison, for a query with an `item` (provider release) and an `edition`. */
const COMPARISON_SQL = `
  item.title, item.version,
  (SELECT GROUP_CONCAT(credit.credited_name, ' ') FROM ProviderItemCredits credit
   WHERE credit.item_id = item.id OR credit.item_id IN (
     SELECT member_item_id FROM ProviderEditionMembers WHERE provider_edition_item_id = item.id
   )) AS artist_credit,
  edition.title || ' ' || COALESCE(edition.disambiguation, '') AS canonical_title,
  (SELECT artist.name FROM Albums album JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
   WHERE album.id = edition.release_group_id) AS artist,
  (SELECT JSON_GROUP_ARRAY(track.title) FROM Tracks track WHERE track.album_edition_id = edition.id) AS track_titles`;

interface ComparisonRow {
  title: string | null;
  version: string | null;
  artist_credit: string | null;
  canonical_title: string;
  artist: string | null;
  track_titles: string;
}

function markerOf(row: ComparisonRow): string | null {
  return derivativeMarker(
    { title: row.title, version: row.version, artistCredit: row.artist_credit },
    { title: row.canonical_title, artist: row.artist, trackTitles: JSON.parse(row.track_titles) as string[] },
  );
}

/** Whether a stored provider release only imitates this edition. */
export function imitatesEdition(db: Database.Database, providerEditionItemId: number, editionId: number): boolean {
  return markerOf(db.prepare(`
    SELECT ${COMPARISON_SQL} FROM ProviderItems item JOIN AlbumEditions edition ON edition.id = ? WHERE item.id = ?
  `).get(editionId, providerEditionItemId) as ComparisonRow) !== null;
}

/** Provider releases in one window of ids that are matched to a release they only imitate. */
export function readDerivativeMatches(db: Database.Database, after: number, to: number): Array<{ releaseId: number; matchId: number }> {
  return (db.prepare(`
    SELECT item.id, edition_match.id AS match_id, ${COMPARISON_SQL}
    FROM ProviderItems item
    JOIN ProviderEditionMatches edition_match
      ON edition_match.provider_edition_item_id = item.id
     AND edition_match.match_state = 'accepted'
     AND edition_match.decision_source = 'automatic'
    JOIN AlbumEditions edition ON edition.id = edition_match.edition_id
    WHERE item.id > ? AND item.id <= ? AND item.entity_type = 'release' AND (${MARKER_WORDS_SQL})
  `).all(after, to) as Array<ComparisonRow & { id: number; match_id: number }>)
    .filter((row) => markerOf(row) !== null)
    .map((row) => ({ releaseId: row.id, matchId: row.match_id }));
}

export interface DerivativeSourceFile {
  filePath: string;
  provider: string | null;
  providerId: string | null;
  sourceTitle: string | null;
  marker: string;
}

/** On-disk files that were downloaded from such a release. Read-only. */
export function listDerivativeSourceFiles(db: Database.Database): DerivativeSourceFile[] {
  const rows = db.prepare(`
    SELECT DISTINCT item.provider, item.provider_id, file.file_path, ${COMPARISON_SQL}
    FROM ProviderItems item
    JOIN ProviderEditionMembers member ON member.provider_edition_item_id = item.id
    JOIN TrackFiles file ON file.provider_item_id = member.member_item_id
    JOIN AlbumEditions edition ON edition.id = file.album_edition_id
    WHERE item.entity_type = 'release' AND (${MARKER_WORDS_SQL})
    ORDER BY file.file_path
  `).all() as Array<ComparisonRow & { provider: string; provider_id: string; file_path: string }>;
  return rows.flatMap((row) => {
    const marker = markerOf(row);
    return marker === null ? [] : [{
      filePath: row.file_path,
      provider: row.provider,
      providerId: row.provider_id,
      sourceTitle: row.title,
      marker,
    }];
  });
}
