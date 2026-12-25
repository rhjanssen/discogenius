import type Database from "better-sqlite3";

/**
 * A karaoke, tribute or cover version by somebody else never stands in for the
 * real song, and neither does any other release that none of its artists made. A
 * cover or tribute the artist made is a release like any other, and a karaoke
 * release belongs to the karaoke edition.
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

/** What the services write when they do not name an artist. */
const NO_ARTIST = /^(?:unknown artist|various(?: artists)?|verschillende artiesten|verschiedene (?:interpreten|kunstler)|multi interpretes|artistes divers|artisti vari|vari(?:os|ous) artistas|varios artistas)$/;

function nameWords(name: string | null | undefined): string {
  return String(name || "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function sameArtistName(left: string, right: string): boolean {
  return left.replaceAll(" ", "") === right.replaceAll(" ", "")
    || ` ${left} `.includes(` ${right} `) || ` ${right} `.includes(` ${left} `);
}

/**
 * Whether none of the artists a service names is on this album, by the credits
 * of the album and of its recordings: a composer's album names its performers
 * there. MusicBrainz credits a classical album to "composer; performers" and its
 * recordings to the performers alone, so naming the composer next to other
 * performers is another performance. False when either side leaves its artists
 * out, and for SoundCloud, which names the account that uploaded it.
 */
export function isByAnotherArtist(
  db: Database.Database,
  releaseGroupId: number,
  provider: string,
  creditedNames: ReadonlyArray<string | null | undefined>,
): boolean {
  if (provider === "soundcloud") return false;
  const credited = [...new Set(creditedNames.map(nameWords))].filter((name) => name !== "" && !NO_ARTIST.test(name));
  if (credited.length === 0) return false;
  const artists = db.prepare(`
    WITH credits (artist_id, credited_name, source) AS (
      SELECT artist_metadata_id, NULL, 'album first' FROM Albums WHERE id = @releaseGroupId
      UNION SELECT artist_id, credited_name, 'album' FROM ReleaseGroupArtistCredits WHERE release_group_id = @releaseGroupId
      UNION SELECT recording.artist_metadata_id, NULL, 'recording'
        FROM AlbumEditions edition JOIN Tracks track ON track.album_edition_id = edition.id
        JOIN Recordings recording ON recording.id = track.recording_id
        WHERE edition.release_group_id = @releaseGroupId
      UNION SELECT credit.artist_id, credit.credited_name, 'recording'
        FROM AlbumEditions edition JOIN Tracks track ON track.album_edition_id = edition.id
        JOIN RecordingArtistCredits credit ON credit.recording_id = track.recording_id
        WHERE edition.release_group_id = @releaseGroupId
    )
    SELECT credits.source, artist.id, credits.credited_name, artist.name, artist.sort_name, artist.aliases
    FROM credits JOIN ArtistMetadata artist ON artist.id = credits.artist_id
  `).all({ releaseGroupId }) as Array<{ source: string; id: number; credited_name: string | null; name: string | null; sort_name: string | null; aliases: string | null }>;
  const namesOf = (rows: typeof artists) => [...new Set(rows.flatMap((artist) => [
    artist.credited_name, artist.name, artist.sort_name,
    ...(JSON.parse(artist.aliases || "[]") as Array<string | { name?: string }>)
      .map((alias) => typeof alias === "string" ? alias : alias.name),
  ].map(nameWords).filter(Boolean)))];
  const names = namesOf(artists);
  if (names.length === 0 || names.some((name) => NO_ARTIST.test(name))) return false;
  const known = (among: string[]) => credited.filter((name) => among.some((artist) => sameArtistName(name, artist))).length;
  if (known(names) === 0) return true;
  if (known(names) === credited.length) return false;
  const first = artists.find((artist) => artist.source === "album first")?.id;
  const idsOf = (source: string) => new Set(artists.filter((artist) => artist.source === source).map((artist) => artist.id));
  const performing = idsOf("recording");
  const firstIsComposer = first !== undefined && !performing.has(first) && [...idsOf("album")].some((id) => performing.has(id));
  return firstIsComposer && known(namesOf(artists.filter((artist) => artist.id !== first))) === 0;
}

/** From this many tracks, equal lengths on all of them say it is the same recording. */
export const MIN_TRACKS_TO_COMPARE_LENGTHS = 4;
/** Another performance of the same music is further off than this on at least one track. */
const SAME_RECORDING_TOLERANCE_MS = 3_000;

/** A cast album or soundtrack: the service names the performers and MusicBrainz the composer. */
function hasSameTrackLengths(db: Database.Database, providerEditionItemId: number, editionId: number): boolean {
  const lengths = db.prepare(`
    SELECT COUNT(*) AS tracks, MAX(ABS(COALESCE(member.contextual_duration_ms, item.duration_ms) - track.length_ms)) AS difference
    FROM ProviderEditionMembers member
    JOIN ProviderItems item ON item.id = member.member_item_id
    JOIN Tracks track ON track.album_edition_id = ? AND track.medium_position = member.medium_position AND track.position = member.position
    WHERE member.provider_edition_item_id = ? AND track.length_ms > 0
      AND COALESCE(member.contextual_duration_ms, item.duration_ms) > 0
  `).get(editionId, providerEditionItemId) as { tracks: number; difference: number | null };
  return lengths.tracks >= MIN_TRACKS_TO_COMPARE_LENGTHS && lengths.difference! <= SAME_RECORDING_TOLERANCE_MS;
}

/** Both sides of the comparison, for a query with an `item` (provider release) and an `edition`. */
const COMPARISON_SQL = `
  item.id AS release_id, edition.id AS edition_id, item.provider, item.title, item.version, edition.release_group_id,
  (SELECT JSON_GROUP_ARRAY(DISTINCT credit.credited_name) FROM ProviderItemCredits credit
   WHERE credit.item_id = item.id OR credit.item_id IN (
     SELECT member_item_id FROM ProviderEditionMembers WHERE provider_edition_item_id = item.id
   )) AS credited_names,
  EXISTS (SELECT 1 FROM AlbumEditions same_product
   WHERE same_product.release_group_id = edition.release_group_id
     AND item.upc <> '' AND LTRIM(same_product.barcode, '0') = LTRIM(item.upc, '0')) AS same_barcode,
  edition.title || ' ' || COALESCE(edition.disambiguation, '') AS canonical_title,
  (SELECT artist.name FROM Albums album JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
   WHERE album.id = edition.release_group_id) AS artist,
  (SELECT JSON_GROUP_ARRAY(track.title) FROM Tracks track WHERE track.album_edition_id = edition.id) AS track_titles`;

interface ComparisonRow {
  release_id: number;
  edition_id: number;
  provider: string;
  title: string | null;
  version: string | null;
  release_group_id: number;
  credited_names: string;
  same_barcode: number;
  canonical_title: string;
  artist: string | null;
  track_titles: string;
}

function markerOf(db: Database.Database, row: ComparisonRow): string | null {
  const creditedNames = JSON.parse(row.credited_names) as string[];
  return derivativeMarker(
    { title: row.title, version: row.version, artistCredit: creditedNames.join(" ") },
    { title: row.canonical_title, artist: row.artist, trackTitles: JSON.parse(row.track_titles) as string[] },
  ) ?? (!row.same_barcode && isByAnotherArtist(db, row.release_group_id, row.provider, creditedNames)
    && !hasSameTrackLengths(db, row.release_id, row.edition_id) ? "another artist" : null);
}

/** Whether a stored provider release only imitates this edition. */
export function imitatesEdition(db: Database.Database, providerEditionItemId: number, editionId: number): boolean {
  return markerOf(db, db.prepare(`
    SELECT ${COMPARISON_SQL} FROM ProviderItems item JOIN AlbumEditions edition ON edition.id = ? WHERE item.id = ?
  `).get(editionId, providerEditionItemId) as ComparisonRow) !== null;
}

/** Whether a track is only found on releases that imitate this edition. */
export function comesFromAnotherArtist(db: Database.Database, providerTrackItemId: number, editionId: number): boolean {
  const releases = db.prepare("SELECT DISTINCT provider_edition_item_id FROM ProviderEditionMembers WHERE member_item_id = ?")
    .pluck().all(providerTrackItemId) as number[];
  return releases.length > 0 && releases.every((releaseId) => imitatesEdition(db, releaseId, editionId));
}

/** Provider releases in one window of ids that are matched to a release they only imitate. */
export function readDerivativeMatches(db: Database.Database, after: number, to: number): Array<{ releaseId: number; matchId: number }> {
  return (db.prepare(`
    SELECT edition_match.id AS match_id, ${COMPARISON_SQL}
    FROM ProviderItems item
    JOIN ProviderEditionMatches edition_match
      ON edition_match.provider_edition_item_id = item.id
     AND edition_match.match_state = 'accepted'
     AND edition_match.decision_source = 'automatic'
    JOIN AlbumEditions edition ON edition.id = edition_match.edition_id
    WHERE item.id > ? AND item.id <= ? AND item.entity_type = 'release'
  `).all(after, to) as Array<ComparisonRow & { match_id: number }>)
    .filter((row) => markerOf(db, row) !== null)
    .map((row) => ({ releaseId: row.release_id, matchId: row.match_id }));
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
  const sources = db.prepare(`
    SELECT item.provider_id, ${COMPARISON_SQL}
    FROM (
      SELECT DISTINCT member.provider_edition_item_id AS item_id, file.album_edition_id AS edition_id
      FROM TrackFiles file JOIN ProviderEditionMembers member ON member.member_item_id = file.provider_item_id
    ) source
    JOIN ProviderItems item ON item.id = source.item_id
    JOIN AlbumEditions edition ON edition.id = source.edition_id
  `).all() as Array<ComparisonRow & { provider_id: string }>;
  const filePaths = db.prepare(`
    SELECT DISTINCT file.file_path
    FROM ProviderEditionMembers member JOIN TrackFiles file ON file.provider_item_id = member.member_item_id
    WHERE member.provider_edition_item_id = ? AND file.album_edition_id = ?
  `).pluck();
  return sources.flatMap((source) => {
    const marker = markerOf(db, source);
    return marker === null ? [] : (filePaths.all(source.release_id, source.edition_id) as string[]).map((filePath) => ({
      filePath,
      provider: source.provider,
      providerId: source.provider_id,
      sourceTitle: source.title,
      marker,
    }));
  }).sort((left, right) => left.filePath.localeCompare(right.filePath));
}
