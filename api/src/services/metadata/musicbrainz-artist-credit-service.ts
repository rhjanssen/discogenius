import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { getConfigSection } from "../config/config.js";
import type { CatalogArtistCreditReleaseGroup, CatalogTrackArtistCredit } from "../catalog/catalog-provider.js";
import { getMusicBrainzReleaseGroupIncludeDecision } from "./musicbrainz-release-group-filter.js";
import { VARIOUS_ARTISTS_MBID } from "./various-artists.js";


function isVariousArtistsCredit(credit: { artistId?: string | null; name?: string | null; artistName?: string | null }): boolean {
  const mbid = String(credit.artistId || "").trim().toLowerCase();
  if (mbid === VARIOUS_ARTISTS_MBID) return true;
  const canonical = String(credit.artistName || credit.name || "").trim().toLowerCase();
  return canonical === "various artists";
}

function isReleaseGroupPreservedLocally(releaseGroupMbid: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1
    FROM Albums album
    WHERE album.mbid = ?
      AND (
        EXISTS (SELECT 1 FROM LibraryAlbums la WHERE la.release_group_id = album.id)
        OR EXISTS (SELECT 1 FROM TrackFiles tf WHERE tf.release_group_id = album.id OR tf.canonical_release_group_mbid = album.mbid)
      )
    LIMIT 1
  `).get(releaseGroupMbid));
}

export type CanonicalAlbumArtist = {
  artistId: string;
  name: string;
  joinPhrase: string;
  picture: string | null;
  coverImageUrl: string | null;
};

export type CanonicalArtistCreditPart = {
  artistMbid: string;
  artistName: string;
  artistSortName: string | null;
  creditedName: string;
  joinPhrase: string;
};

export type ArtistCreditEntry = {
  id: string;
  name: string;
  join_phrase: string;
};

const CREDIT_BATCH_SIZE = 500;

export function toArtistCreditEntries(parts: ReadonlyArray<CanonicalArtistCreditPart>): ArtistCreditEntry[] {
  return parts
    .map((part) => ({
      id: part.artistMbid,
      name: part.creditedName.trim() || part.artistName.trim(),
      join_phrase: part.joinPhrase,
    }))
    .filter((entry) => entry.name.length > 0);
}

/** Fallback parser for legacy `Recordings.credits` JSON before canonical credit rows exist. */
export function parseFallbackArtistCredits(raw: string | null | undefined): ArtistCreditEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const credits = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.["artist-credit"])
        ? parsed["artist-credit"]
        : Array.isArray(parsed?.artistCredits)
          ? parsed.artistCredits
          : Array.isArray(parsed?.artist_credits)
            ? parsed.artist_credits
            : [];
    return credits
      .filter((credit: unknown): credit is Record<string, any> => Boolean(credit && typeof credit === "object"))
      .map((credit: Record<string, any>) => ({
        id: String(credit.id || credit.artist?.id || credit.artistId || "").trim(),
        name: String(credit.name || credit.artist?.name || "").trim(),
        join_phrase: String(credit.join_phrase ?? credit.joinPhrase ?? credit.joinphrase ?? ""),
      }))
      .filter((credit: ArtistCreditEntry) => credit.name.length > 0);
  } catch {
    return [];
  }
}

function readCanonicalCreditsByOwnerIds(
  table: "TrackArtistCredits" | "RecordingArtistCredits",
  ownerColumn: "track_id" | "recording_id",
  ownerIds: ReadonlyArray<number | null | undefined>,
): Map<number, CanonicalArtistCreditPart[]> {
  const uniqueIds = Array.from(new Set(
    ownerIds.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0),
  ));
  const result = new Map<number, CanonicalArtistCreditPart[]>();
  if (uniqueIds.length === 0) return result;

  for (let offset = 0; offset < uniqueIds.length; offset += CREDIT_BATCH_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + CREDIT_BATCH_SIZE);
    const marks = chunk.map(() => "?").join(", ");
    const rows = db.prepare(`
      SELECT
        credit.${ownerColumn} AS owner_id,
        COALESCE(artist.mbid, '') AS artist_mbid,
        COALESCE(artist.name, '') AS artist_name,
        artist.sort_name AS artist_sort_name,
        credit.credited_name,
        credit.join_phrase
      FROM ${table} credit
      JOIN ArtistMetadata artist ON artist.id = credit.artist_id
      WHERE credit.${ownerColumn} IN (${marks})
      ORDER BY credit.${ownerColumn} ASC, credit.ordinal ASC
    `).all(...chunk) as Array<{
      owner_id: number;
      artist_mbid: string;
      artist_name: string;
      artist_sort_name: string | null;
      credited_name: string;
      join_phrase: string;
    }>;

    for (const row of rows) {
      const part: CanonicalArtistCreditPart = {
        artistMbid: row.artist_mbid,
        artistName: row.artist_name,
        artistSortName: row.artist_sort_name,
        creditedName: row.credited_name,
        joinPhrase: row.join_phrase,
      };
      const existing = result.get(row.owner_id);
      if (existing) {
        existing.push(part);
      } else {
        result.set(row.owner_id, [part]);
      }
    }
  }

  return result;
}

type MusicBrainzArtistCredit = {
  artistId: string;
  /** Credited-as name (credit tables only). */
  name: string;
  joinPhrase: string;
  /** The artist's own MusicBrainz name, when the source supplies it. */
  artistName?: string | null;
  artistSortName?: string | null;
};

type MusicBrainzReleaseGroup = {
  id?: string;
  title?: string;
  "primary-type"?: string;
  "secondary-types"?: string[];
  "first-release-date"?: string;
  disambiguation?: string;
  "artist-credit"?: unknown[];
};

function catalogReleaseGroupToMusicBrainzReleaseGroup(group: CatalogArtistCreditReleaseGroup): MusicBrainzReleaseGroup {
  return {
    id: group.id,
    title: group.title,
    "primary-type": group.primaryType || undefined,
    "secondary-types": group.secondaryTypes || [],
    "first-release-date": group.firstReleaseDate || undefined,
    disambiguation: group.disambiguation || undefined,
    "artist-credit": group.artistCredits.map((credit) => ({
      name: credit.name,
      joinphrase: credit.joinPhrase,
      artist: {
        id: credit.artistId,
        // The artist's own name. Falling back to the credited-as name here is
        // what turned "Afrojack" into "AFROJACK" and "Michael Jackson" into "MJ".
        name: credit.artistName || undefined,
        "sort-name": credit.artistSortName || undefined,
      },
    })),
  };
}

async function fetchCreditedReleaseGroups(artistMbid: string): Promise<MusicBrainzReleaseGroup[]> {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const activeProvider = catalogProviderRegistry.getActive();
  if (typeof activeProvider.getCreditedReleaseGroupsForArtist === "function") {
    return (await activeProvider.getCreditedReleaseGroupsForArtist(artistMbid))
      .map(catalogReleaseGroupToMusicBrainzReleaseGroup);
  }

  // Servarr has no credited-release-group browse. Do not call musicbrainz.org:
  // a 503 there used to fail the whole RefreshArtist. Credits stay empty until
  // the selected catalog can serve them (MusicBrainz-local).
  return [];
}

function parseArtistCredits(rawCredits: unknown, fallbackArtistMbid?: string): MusicBrainzArtistCredit[] {
  if (!Array.isArray(rawCredits)) {
    return fallbackArtistMbid
      ? [{ artistId: fallbackArtistMbid, name: fallbackArtistMbid, joinPhrase: "" }]
      : [];
  }

  return rawCredits
    .map((rawCredit: any) => {
      const artistId = String(rawCredit?.artist?.id || "").trim();
      const name = String(rawCredit?.name || rawCredit?.artist?.name || "").trim();
      if (!artistId || !name) {
        return null;
      }

      return {
        artistId,
        name,
        joinPhrase: String(rawCredit?.joinphrase || ""),
        artistName: String(rawCredit?.artist?.name || "").trim() || null,
        artistSortName: String(rawCredit?.artist?.["sort-name"] || "").trim() || null,
      };
    })
    .filter(Boolean) as MusicBrainzArtistCredit[];
}

const CREDIT_TABLES = ["ReleaseGroupArtistCredits", "ReleaseArtistCredits", "RecordingArtistCredits", "TrackArtistCredits"];
const CREDIT_SCAN_ROWS = 50_000;
const NAMED_CREDITS_MARKER = "maintenance.artist-credits-named";

/**
 * Credits mint catalog rows only. Library membership is never created here.
 *
 * ArtistMetadata.name is the artist's own MusicBrainz name. A credited-as name
 * ("AFROJACK", "MJ", "The Golden Earrings") may seed a row that does not exist
 * yet, but it never overwrites an existing name: only `artistName` (the
 * artist's own name from the catalogue) does. Every tag, folder, and Plex/
 * Jellyfin artist reads this column.
 */
const ENSURE_ARTIST_SQL = `
  INSERT INTO ArtistMetadata (mbid, name, sort_name, updated_at)
  VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(mbid) DO UPDATE SET
    name = CASE
      WHEN ? IS NOT NULL THEN ?
      WHEN ArtistMetadata.name IS NULL OR TRIM(ArtistMetadata.name) = '' OR ArtistMetadata.name = ArtistMetadata.mbid
        THEN CASE WHEN excluded.name = excluded.mbid THEN ArtistMetadata.name ELSE excluded.name END
      ELSE ArtistMetadata.name
    END,
    sort_name = COALESCE(?, ArtistMetadata.sort_name),
    updated_at = CURRENT_TIMESTAMP
`;

const UPSERT_SCOPE_SQL = `
  INSERT INTO ArtistReleaseGroups (
    artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship, updated_at
  )
  SELECT
    canonical.id,
    ?,
    albums.id,
    ?,
    ?,
    CURRENT_TIMESTAMP
  FROM ArtistMetadata canonical
  LEFT JOIN Albums albums ON albums.mbid = ?
  WHERE canonical.mbid = ?
  ON CONFLICT(artist_mbid, release_group_mbid, relationship) DO UPDATE SET
    artist_metadata_id = excluded.artist_metadata_id,
    release_group_id = excluded.release_group_id,
    updated_at = CURRENT_TIMESTAMP
`;

function prepareEnsureArtist() {
  const stmt = db.prepare(ENSURE_ARTIST_SQL);
  return (artist: MusicBrainzArtistCredit): void => {
    const canonicalName = String(artist.artistName || "").trim() || null;
    const canonicalSort = String(artist.artistSortName || "").trim() || null;
    const seedName = canonicalName || artist.name;
    stmt.run(artist.artistId, seedName, canonicalSort ?? seedName, canonicalName, canonicalName, canonicalSort);
  };
}

function prepareUpsertScope() {
  const stmt = db.prepare(UPSERT_SCOPE_SQL);
  return (artistMbid: string, releaseGroupMbid: string, relationship: string): void => {
    stmt.run(artistMbid, releaseGroupMbid, relationship, releaseGroupMbid, artistMbid);
  };
}

function ensureArtist(artist: MusicBrainzArtistCredit, _origin = "musicbrainz-credit"): void {
  prepareEnsureArtist()(artist);
}

function upsertScope(artistMbid: string, releaseGroupMbid: string, relationship: string): void {
  prepareUpsertScope()(artistMbid, releaseGroupMbid, relationship);
}

const CREDIT_OWNER = { ReleaseGroupArtistCredits: "release_group_id", ReleaseArtistCredits: "edition_id" } as const;
type CreditTable = keyof typeof CREDIT_OWNER;

/** The stored credits of an album or edition, in the shape `creditKey` gives incoming ones. */
function storedCreditKeySql(table: CreditTable, owner: string): string {
  return `(
    SELECT json_group_array(json_array(artist.mbid, credit.credited_name, credit.join_phrase) ORDER BY credit.ordinal)
    FROM ${table} credit
    JOIN ArtistMetadata artist ON artist.id = credit.artist_id
    WHERE credit.${CREDIT_OWNER[table]} = ${owner}
  )`;
}

function creditKey(credits: MusicBrainzArtistCredit[]): string {
  return JSON.stringify(credits.map((credit) => [credit.artistId, credit.name, credit.joinPhrase]));
}

function albumFacts(releaseGroup: MusicBrainzReleaseGroup, credits: MusicBrainzArtistCredit[]) {
  return {
    artist_mbid: credits[0].artistId,
    title: String(releaseGroup.title || ""),
    primary_type: releaseGroup["primary-type"] || null,
    secondary_types: JSON.stringify(releaseGroup["secondary-types"] || []),
    first_release_date: releaseGroup["first-release-date"] || null,
    disambiguation: releaseGroup.disambiguation || null,
  };
}

/**
 * True when a refresh would store what is already there. A refresh finds almost
 * every album unchanged, and rewriting one costs its search index entry, its
 * credits and the credits of all its editions, with the writer held.
 */
function isAlbumCreditStored(
  releaseGroupMbid: string,
  facts: ReturnType<typeof albumFacts>,
  credits: MusicBrainzArtistCredit[],
  artistMbid: string,
): boolean {
  const album = db.prepare(`
    SELECT id, artist_mbid, title, primary_type, secondary_types, first_release_date, disambiguation,
      ${storedCreditKeySql("ReleaseGroupArtistCredits", "Albums.id")} AS credits,
      EXISTS (
        SELECT 1 FROM AlbumEditions edition
        WHERE edition.release_group_id = Albums.id
          AND NOT EXISTS (SELECT 1 FROM ReleaseArtistCredits credit WHERE credit.edition_id = edition.id)
      ) AS uncredited_edition
    FROM Albums
    WHERE mbid = ? AND artist_metadata_id IS NOT NULL
  `).get(releaseGroupMbid) as (typeof facts & { id: number; credits: string; uncredited_edition: number }) | undefined;
  if (!album || album.uncredited_edition || album.credits !== creditKey(credits)) return false;
  if ((Object.keys(facts) as Array<keyof typeof facts>).some((column) => facts[column] !== album[column])) return false;

  const artist = db.prepare(`
    SELECT 1 FROM ArtistMetadata
    WHERE mbid = @mbid AND sort_name IS COALESCE(@sortName, sort_name)
      AND (name = @name OR (@name IS NULL AND TRIM(name) NOT IN ('', mbid)))
  `);
  const scope = db.prepare(`
    SELECT 1 FROM ArtistReleaseGroups
    WHERE artist_mbid = ? AND release_group_mbid = ? AND relationship = ? AND release_group_id = ?
  `);
  return Boolean(scope.get(artistMbid, releaseGroupMbid, "credited", album.id))
    && credits.every((credit, index) => (
      artist.get({ mbid: credit.artistId, name: credit.artistName || null, sortName: credit.artistSortName || null })
      && scope.get(credit.artistId, releaseGroupMbid, index === 0 ? "primary" : "album-credit", album.id)
    ));
}

function prepareReplaceAlbumArtists() {
  const selectAlbumId = db.prepare("SELECT id FROM Albums WHERE mbid = ?");
  const selectArtistId = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?");
  const selectMatchingEditions = db.prepare(`
    SELECT id FROM AlbumEditions
    WHERE (release_group_id = ? OR release_group_mbid = ?)
      AND ${storedCreditKeySql("ReleaseArtistCredits", "AlbumEditions.id")}
        IN ('[]', ${storedCreditKeySql("ReleaseGroupArtistCredits", "?")})
  `);
  const deleteRgCredits = db.prepare("DELETE FROM ReleaseGroupArtistCredits WHERE release_group_id = ?");
  const insertRgCredit = db.prepare(`
    INSERT INTO ReleaseGroupArtistCredits (release_group_id, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteEditionCredits = db.prepare("DELETE FROM ReleaseArtistCredits WHERE edition_id = ?");
  const insertEditionCredit = db.prepare(`
    INSERT INTO ReleaseArtistCredits (edition_id, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteAlbumArtists = db.prepare("DELETE FROM AlbumArtists WHERE release_group_mbid = ?");
  const insertAlbumArtist = db.prepare(`
    INSERT INTO AlbumArtists (
      release_group_id, release_group_mbid, artist_metadata_id, artist_mbid,
      ord, credited_name, join_phrase, is_primary, updated_at
    )
    SELECT
      albums.id,
      ?,
      canonical.id,
      ?,
      ?,
      ?,
      ?,
      ?,
      CURRENT_TIMESTAMP
    FROM ArtistMetadata canonical
    LEFT JOIN Albums albums ON albums.mbid = ?
    WHERE canonical.mbid = ?
  `);

  return (
    releaseGroupMbid: string,
    credits: MusicBrainzArtistCredit[],
    artistIdByMbid?: ReadonlyMap<string, number>,
  ): void => {
    const releaseGroup = selectAlbumId.get(releaseGroupMbid) as { id: number } | undefined;
    const integerCredits = credits.flatMap((credit, index) => {
      const id = artistIdByMbid?.get(credit.artistId)
        ?? (selectArtistId.get(credit.artistId) as { id: number } | undefined)?.id;
      if (!id) return [];
      return [{ artistId: id, ordinal: index, creditedName: credit.name, joinPhrase: credit.joinPhrase }];
    });
    if (releaseGroup && integerCredits.length > 0) {
      // An edition can have credits of its own. Only those without any, or with
      // the album's previous ones, follow the album.
      const editions = selectMatchingEditions.all(releaseGroup.id, releaseGroupMbid, releaseGroup.id) as Array<{ id: number }>;
      deleteRgCredits.run(releaseGroup.id);
      for (const credit of integerCredits) {
        insertRgCredit.run(releaseGroup.id, credit.artistId, credit.ordinal, credit.creditedName, credit.joinPhrase || "");
      }
      for (const edition of editions) {
        deleteEditionCredits.run(edition.id);
        for (const credit of integerCredits) {
          insertEditionCredit.run(edition.id, credit.artistId, credit.ordinal, credit.creditedName, credit.joinPhrase || "");
        }
      }
    }

    deleteAlbumArtists.run(releaseGroupMbid);
    credits.forEach((credit, index) => {
      insertAlbumArtist.run(
        releaseGroupMbid,
        credit.artistId,
        index,
        credit.name,
        credit.joinPhrase,
        index === 0 ? 1 : 0,
        releaseGroupMbid,
        credit.artistId,
      );
    });
  };
}

function replaceAlbumArtists(releaseGroupMbid: string, credits: MusicBrainzArtistCredit[]): void {
  prepareReplaceAlbumArtists()(releaseGroupMbid, credits);
}

export class MusicBrainzArtistCreditService {
  static ensureArtist(artistMbid: string, artistName?: string, origin = "musicbrainz-primary"): void {
    // Callers pass the catalogue artist's own name (or nothing).
    ensureArtist({
      artistId: artistMbid,
      name: String(artistName || artistMbid).trim(),
      joinPhrase: "",
      artistName: String(artistName || "").trim() || null,
    }, origin);
  }

  /** Credits stored before the artist's name was known carry the MBID as the credited name. */
  static nameArtistCredits(artistMbid: string): void {
    const artist = db.prepare("SELECT id, name FROM ArtistMetadata WHERE mbid = ? AND name <> mbid")
      .get(artistMbid) as { id: number; name: string } | undefined;
    if (!artist) return;
    for (const table of CREDIT_TABLES) {
      db.prepare(`UPDATE ${table} SET credited_name = ? WHERE artist_id = ? AND credited_name = ?`)
        .run(artist.name, artist.id, artistMbid);
    }
    db.prepare("UPDATE AlbumArtists SET credited_name = ? WHERE artist_mbid = ? AND credited_name = ?")
      .run(artist.name, artistMbid, artistMbid);
  }

  /**
   * One pass over the credits earlier versions stored, which could hold the
   * MBID for an artist that has a name by now. Read in ranges: these tables have
   * millions of rows. Returns the number of artists corrected.
   */
  static async nameStoredArtistCredits(options: {
    isStopped: () => boolean;
    yieldToEventLoop: () => Promise<void>;
  }): Promise<number> {
    if (db.prepare("SELECT 1 FROM config WHERE key = ?").get(NAMED_CREDITS_MARKER)) return 0;
    const artistMbids = new Set<string>();
    for (const table of CREDIT_TABLES) {
      const last = Number(db.prepare(`SELECT MAX(rowid) FROM ${table}`).pluck().get() ?? 0);
      const find = db.prepare(`
        SELECT DISTINCT artist.mbid
        FROM ${table} credit
        JOIN ArtistMetadata artist ON artist.id = credit.artist_id
        WHERE credit.rowid > ? AND credit.rowid <= ?
          AND length(credit.credited_name) = 36
          AND credit.credited_name = artist.mbid AND artist.name <> artist.mbid
      `).pluck();
      for (let from = 0; from < last; from += CREDIT_SCAN_ROWS) {
        for (const mbid of find.all(from, from + CREDIT_SCAN_ROWS) as string[]) artistMbids.add(mbid);
        await options.yieldToEventLoop();
        if (options.isStopped()) return 0;
      }
    }
    await runGatedChunkedWrite([...artistMbids], (mbid) => this.nameArtistCredits(mbid), 20, "credits:name-artists");
    await withSqliteWriteGate(() => db.prepare("INSERT OR IGNORE INTO config (key, value, description) VALUES (?, 'applied', ?)")
      .run(NAMED_CREDITS_MARKER, "Artist credits that held a MusicBrainz ID now hold the artist's name."), "credits:name-artists");
    return artistMbids.size;
  }

  /** Hoisted writer for chunked primary-album syncs whose artist row was already upserted. */
  static preparePrimaryScopeWriter() {
    const writeScope = prepareUpsertScope();
    const hasCreditsStmt = db.prepare(`
      SELECT 1
      FROM ReleaseGroupArtistCredits credit
      JOIN Albums release_group ON release_group.id = credit.release_group_id
      WHERE release_group.mbid = ?
      LIMIT 1
    `);
    const writeAlbumArtists = prepareReplaceAlbumArtists();
    return {
      writeScope(releaseGroupMbid: string, artistMbid: string): void {
        writeScope(artistMbid, releaseGroupMbid, "primary");
      },
      writePrimaryCredits(releaseGroupMbid: string, artistMbid: string, artistName?: string): void {
        if (hasCreditsStmt.get(releaseGroupMbid)) return;
        const name = String(artistName || artistMbid).trim();
        writeAlbumArtists(releaseGroupMbid, [
          { artistId: artistMbid, name, joinPhrase: "", artistName: String(artistName || "").trim() || null },
        ]);
      },
    };
  }

  static ensurePrimaryScope(releaseGroupMbid: string, artistMbid: string, artistName?: string): void {
    const name = String(artistName || artistMbid).trim();
    const credit = { artistId: artistMbid, name, joinPhrase: "", artistName: String(artistName || "").trim() || null };
    ensureArtist(credit, "musicbrainz-primary");
    upsertScope(artistMbid, releaseGroupMbid, "primary");

    const existing = db.prepare(`
      SELECT 1
      FROM ReleaseGroupArtistCredits credit
      JOIN Albums release_group ON release_group.id = credit.release_group_id
      WHERE release_group.mbid = ?
      LIMIT 1
    `).get(releaseGroupMbid);
    if (!existing) {
      replaceAlbumArtists(releaseGroupMbid, [credit]);
    }
  }

  static async syncCreditedReleaseGroupsForArtist(artistMbid: string): Promise<{
    releaseGroups: number;
    artists: number;
    artistMbids: string[];
  }> {
    const seenArtists = new Set<string>();
    const rawReleaseGroups = await fetchCreditedReleaseGroups(artistMbid);
    const filtering = getConfigSection("filtering");
    const normalizedArtistMbid = String(artistMbid || "").trim().toLowerCase();

    // Filter credited release groups BEFORE ingesting them into SQLite:
    // never copy Various Artists compilations or release-type-excluded
    // collaborations wholesale unless the release group is already monitored
    // or file-backed in the user's library.
    const changed: Array<{ releaseGroupMbid: string; facts: ReturnType<typeof albumFacts>; credits: MusicBrainzArtistCredit[] }> = [];
    let releaseGroupCount = 0;
    for (const releaseGroup of rawReleaseGroups) {
      const releaseGroupMbid = String(releaseGroup.id || "").trim();
      if (!releaseGroupMbid) continue;
      const credits = parseArtistCredits(releaseGroup["artist-credit"], artistMbid);
      if (credits.length === 0) continue;

      const owner = credits[0];
      const isOwnPrimary = owner.artistId.trim().toLowerCase() === normalizedArtistMbid;
      if (!isOwnPrimary) {
        const preserved = isReleaseGroupPreservedLocally(releaseGroupMbid);
        if (!preserved) {
          if (isVariousArtistsCredit(owner)) continue;
          const decision = getMusicBrainzReleaseGroupIncludeDecision({
            primary_type: releaseGroup["primary-type"] || null,
            secondary_types: releaseGroup["secondary-types"] || [],
          }, filtering);
          if (!decision.include) continue;
        }
      }
      releaseGroupCount += 1;
      for (const credit of credits) seenArtists.add(credit.artistId);
      const facts = albumFacts(releaseGroup, credits);
      if (!isAlbumCreditStored(releaseGroupMbid, facts, credits, artistMbid)) changed.push({ releaseGroupMbid, facts, credits });
      if (releaseGroupCount % 50 === 0) await yieldToEventLoop();
    }

    // Diff album facts, scopes, and unique artists outside the write gate so
    // each changed artist/album/scope is written at most once with hoisted
    // statements in bounded 25-item chunks.
    const artistMatches = db.prepare(`
      SELECT 1 FROM ArtistMetadata
      WHERE mbid = @mbid AND sort_name IS COALESCE(@sortName, sort_name)
        AND (name = @name OR (@name IS NULL AND TRIM(name) NOT IN ('', mbid)))
    `);
    const selectAlbumDiff = db.prepare(`
      SELECT id, artist_mbid, title, primary_type, secondary_types, first_release_date, disambiguation,
        ${storedCreditKeySql("ReleaseGroupArtistCredits", "Albums.id")} AS credits,
        EXISTS (
          SELECT 1 FROM AlbumEditions edition
          WHERE edition.release_group_id = Albums.id
            AND NOT EXISTS (SELECT 1 FROM ReleaseArtistCredits credit WHERE credit.edition_id = edition.id)
        ) AS uncredited_edition
      FROM Albums
      WHERE mbid = ? AND artist_metadata_id IS NOT NULL
    `);
    const selectScope = db.prepare(`
      SELECT 1 FROM ArtistReleaseGroups
      WHERE artist_mbid = ? AND release_group_mbid = ? AND relationship = ? AND release_group_id = ?
    `);

    const mergedArtists = new Map<string, MusicBrainzArtistCredit>();
    const writeItems: Array<{
      releaseGroupMbid: string;
      facts: ReturnType<typeof albumFacts>;
      credits: MusicBrainzArtistCredit[];
      needsAlbumWrite: boolean;
      needsCreditsWrite: boolean;
      scopesToWrite: Array<{ artistMbid: string; relationship: string }>;
    }> = [];
    for (const item of changed) {
      for (const credit of item.credits) {
        const prev = mergedArtists.get(credit.artistId);
        if (!prev) {
          mergedArtists.set(credit.artistId, credit);
        } else {
          mergedArtists.set(credit.artistId, {
            ...prev,
            artistName: prev.artistName || credit.artistName || null,
            artistSortName: prev.artistSortName || credit.artistSortName || null,
          });
        }
      }
      const stored = selectAlbumDiff.get(item.releaseGroupMbid) as
        (typeof item.facts & { id: number; credits: string; uncredited_edition: number }) | undefined;
      const needsAlbumWrite = !stored
        || (Object.keys(item.facts) as Array<keyof typeof item.facts>).some((column) => item.facts[column] !== stored[column]);
      const needsCreditsWrite = !stored
        || Boolean(stored.uncredited_edition)
        || stored.credits !== creditKey(item.credits);
      const scopesToWrite: Array<{ artistMbid: string; relationship: string }> = [];
      item.credits.forEach((credit, index) => {
        const relationship = index === 0 ? "primary" : "album-credit";
        if (!stored || !selectScope.get(credit.artistId, item.releaseGroupMbid, relationship, stored.id)) {
          scopesToWrite.push({ artistMbid: credit.artistId, relationship });
        }
      });
      if (!stored || !selectScope.get(artistMbid, item.releaseGroupMbid, "credited", stored.id)) {
        scopesToWrite.push({ artistMbid, relationship: "credited" });
      }
      writeItems.push({ ...item, needsAlbumWrite, needsCreditsWrite, scopesToWrite });
    }

    const artistsToUpsert: MusicBrainzArtistCredit[] = [];
    for (const credit of mergedArtists.values()) {
      if (!artistMatches.get({ mbid: credit.artistId, name: credit.artistName || null, sortName: credit.artistSortName || null })) {
        artistsToUpsert.push(credit);
      }
    }
    if (artistsToUpsert.length > 0) {
      const writeArtist = prepareEnsureArtist();
      await runGatedChunkedWrite(artistsToUpsert, (credit) => {
        writeArtist(credit);
      }, 25, "credited-release-groups");
    }

    if (writeItems.length > 0) {
      const artistIdByMbid = new Map<string, number>();
      const selectArtistId = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?");
      for (const id of mergedArtists.keys()) {
        const row = selectArtistId.get(id) as { id: number } | undefined;
        if (row) artistIdByMbid.set(id, row.id);
      }
      const upsertAlbum = db.prepare(`
        INSERT INTO Albums (
          mbid, artist_metadata_id, artist_mbid, title, primary_type, secondary_types,
          first_release_date, disambiguation, updated_at
        )
        SELECT @mbid, canonical.id, @artist_mbid, @title, @primary_type, @secondary_types,
          @first_release_date, @disambiguation, CURRENT_TIMESTAMP
        FROM ArtistMetadata canonical
        WHERE canonical.mbid = @artist_mbid
        ON CONFLICT(mbid) DO UPDATE SET
          artist_metadata_id = excluded.artist_metadata_id,
          artist_mbid = excluded.artist_mbid,
          title = excluded.title,
          primary_type = excluded.primary_type,
          secondary_types = excluded.secondary_types,
          first_release_date = excluded.first_release_date,
          disambiguation = excluded.disambiguation,
          updated_at = CURRENT_TIMESTAMP
      `);
      const writeAlbumArtists = prepareReplaceAlbumArtists();
      const writeScope = prepareUpsertScope();

      await runGatedChunkedWrite(writeItems, ({ releaseGroupMbid, facts, credits, needsAlbumWrite, needsCreditsWrite, scopesToWrite }) => {
        if (needsAlbumWrite) {
          upsertAlbum.run({ mbid: releaseGroupMbid, ...facts });
        }
        if (needsCreditsWrite) {
          writeAlbumArtists(releaseGroupMbid, credits, artistIdByMbid);
        }
        for (const scope of scopesToWrite) {
          writeScope(scope.artistMbid, releaseGroupMbid, scope.relationship);
        }
      }, 25, "credited-release-groups");
    }

    return {
      releaseGroups: releaseGroupCount,
      artists: seenArtists.size,
      artistMbids: Array.from(seenArtists),
    };
  }

  static getTrackArtistCreditsMap(trackIds: ReadonlyArray<number | null | undefined>): Map<number, CanonicalArtistCreditPart[]> {
    return readCanonicalCreditsByOwnerIds("TrackArtistCredits", "track_id", trackIds);
  }

  static getRecordingArtistCreditsMap(recordingIds: ReadonlyArray<number | null | undefined>): Map<number, CanonicalArtistCreditPart[]> {
    return readCanonicalCreditsByOwnerIds("RecordingArtistCredits", "recording_id", recordingIds);
  }

  /**
   * Resolve track credits in batch: TrackArtistCredits, then RecordingArtistCredits
   * only for rows missing track credits, then legacy Recordings.credits JSON,
   * then the caller's album-artist fallback.
   */
  static resolveTrackArtistCredits(
    items: ReadonlyArray<{
      trackRowId?: number | null;
      recordingRowId?: number | null;
      recordingCredits?: string | null;
      fallbackArtist?: { id: string; name: string } | null;
    }>,
  ): ArtistCreditEntry[][] {
    const trackCreditsById = this.getTrackArtistCreditsMap(items.map((item) => item.trackRowId));
    const missingRecordingIds: Array<number | null | undefined> = [];
    const trackEntriesPerItem = items.map((item) => {
      const id = Number(item.trackRowId);
      const entries = Number.isInteger(id) && id > 0
        ? toArtistCreditEntries(trackCreditsById.get(id) ?? [])
        : [];
      if (entries.length === 0) {
        missingRecordingIds.push(item.recordingRowId);
      }
      return entries;
    });
    const recordingCreditsById = this.getRecordingArtistCreditsMap(missingRecordingIds);

    return items.map((item, index) => {
      if (trackEntriesPerItem[index].length > 0) {
        return trackEntriesPerItem[index];
      }
      const recordingId = Number(item.recordingRowId);
      const recordingEntries = Number.isInteger(recordingId) && recordingId > 0
        ? toArtistCreditEntries(recordingCreditsById.get(recordingId) ?? [])
        : [];
      if (recordingEntries.length > 0) {
        return recordingEntries;
      }
      const jsonEntries = parseFallbackArtistCredits(item.recordingCredits);
      if (jsonEntries.length > 0) {
        return jsonEntries;
      }
      if (item.fallbackArtist) {
        return [{ id: item.fallbackArtist.id, name: item.fallbackArtist.name, join_phrase: "" }];
      }
      return [];
    });
  }

  static getAlbumArtists(releaseGroupMbid: string): CanonicalAlbumArtist[] {
    const integerRows = db.prepare(`
      SELECT
        canonical.mbid AS artistId,
        credit.credited_name AS name,
        credit.join_phrase AS joinPhrase,
        a.picture,
        a.cover_image_url AS coverImageUrl
      FROM ReleaseGroupArtistCredits credit
      JOIN Albums release_group ON release_group.id = credit.release_group_id
      JOIN ArtistMetadata canonical ON canonical.id = credit.artist_id
      LEFT JOIN ArtistMetadata a ON a.mbid = canonical.mbid
      WHERE release_group.mbid = ?
      ORDER BY credit.ordinal ASC
    `).all(releaseGroupMbid) as CanonicalAlbumArtist[];
    if (integerRows.length > 0) {
      return integerRows;
    }

    return db.prepare(`
      SELECT
        aa.artist_mbid AS artistId,
        aa.credited_name AS name,
        aa.join_phrase AS joinPhrase,
        a.picture,
        a.cover_image_url AS coverImageUrl
      FROM AlbumArtists aa
      LEFT JOIN ArtistMetadata a ON a.mbid = aa.artist_mbid
      WHERE aa.release_group_mbid = ?
      ORDER BY aa.ord ASC
    `).all(releaseGroupMbid) as CanonicalAlbumArtist[];
  }

  static getAlbumArtistsMap(releaseGroupMbids: string[]): Map<string, CanonicalAlbumArtist[]> {
    const uniqueMbids = Array.from(new Set(releaseGroupMbids.filter(Boolean)));
    if (uniqueMbids.length === 0) {
      return new Map();
    }

    const marks = uniqueMbids.map(() => "?").join(", ");
    const integerRows = db.prepare(`
      SELECT
        release_group.mbid AS releaseGroupMbid,
        canonical.mbid AS artistId,
        credit.credited_name AS name,
        credit.join_phrase AS joinPhrase,
        a.picture,
        a.cover_image_url AS coverImageUrl
      FROM ReleaseGroupArtistCredits credit
      JOIN Albums release_group ON release_group.id = credit.release_group_id
      JOIN ArtistMetadata canonical ON canonical.id = credit.artist_id
      LEFT JOIN ArtistMetadata a ON a.mbid = canonical.mbid
      WHERE release_group.mbid IN (${marks})
      ORDER BY release_group.mbid ASC, credit.ordinal ASC
    `).all(...uniqueMbids) as Array<CanonicalAlbumArtist & { releaseGroupMbid: string }>;

    const result = new Map<string, CanonicalAlbumArtist[]>();
    for (const row of integerRows) {
      const artists = result.get(row.releaseGroupMbid) ?? [];
      artists.push({
        artistId: row.artistId,
        name: row.name,
        joinPhrase: row.joinPhrase,
        picture: row.picture,
        coverImageUrl: row.coverImageUrl,
      });
      result.set(row.releaseGroupMbid, artists);
    }
    if (result.size === uniqueMbids.length) {
      return result;
    }

    const leftoverMbids = uniqueMbids.filter((mbid) => !result.has(mbid));
    if (leftoverMbids.length === 0) {
      return result;
    }
    const leftoverMarks = leftoverMbids.map(() => "?").join(", ");
    const rows = db.prepare(`
      SELECT
        aa.release_group_mbid AS releaseGroupMbid,
        aa.artist_mbid AS artistId,
        aa.credited_name AS name,
        aa.join_phrase AS joinPhrase,
        a.picture,
        a.cover_image_url AS coverImageUrl
      FROM AlbumArtists aa
      LEFT JOIN ArtistMetadata a ON a.mbid = aa.artist_mbid
      WHERE aa.release_group_mbid IN (${leftoverMarks})
      ORDER BY aa.release_group_mbid ASC, aa.ord ASC
    `).all(...leftoverMbids) as Array<CanonicalAlbumArtist & { releaseGroupMbid: string }>;

    for (const row of rows) {
      const artists = result.get(row.releaseGroupMbid) ?? [];
      artists.push({
        artistId: row.artistId,
        name: row.name,
        joinPhrase: row.joinPhrase,
        picture: row.picture,
        coverImageUrl: row.coverImageUrl,
      });
      result.set(row.releaseGroupMbid, artists);
    }
    return result;
  }

  static storeAlbumCredits(releaseGroupMbid: string, artistCredits: CatalogTrackArtistCredit[]): void {
    const credits: MusicBrainzArtistCredit[] = artistCredits.map((credit) => ({
      artistId: credit.artistId,
      name: credit.creditedName || credit.artistName,
      joinPhrase: credit.joinPhrase,
      artistName: credit.artistName || null,
      artistSortName: credit.artistSortName,
    }));
    const stored = db.prepare(`SELECT ${storedCreditKeySql("ReleaseGroupArtistCredits", "Albums.id")} FROM Albums WHERE mbid = ?`)
      .pluck().get(releaseGroupMbid);
    if (credits.length === 0 || !stored || stored === creditKey(credits)) return;
    for (const credit of credits) ensureArtist(credit);
    replaceAlbumArtists(releaseGroupMbid, credits);
  }

  /** Editions without a credit of their own take the album's. */
  static materializeIntegerCreditsForReleaseGroup(releaseGroupMbid: string): void {
    const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = ?")
      .get(releaseGroupMbid) as { id: number } | undefined;
    if (!releaseGroup) return;

    db.prepare(`
      INSERT INTO ReleaseArtistCredits (
        edition_id, artist_id, ordinal, credited_name, join_phrase, role
      )
      SELECT e.id, credit.artist_id, credit.ordinal, credit.credited_name, credit.join_phrase, credit.role
      FROM ReleaseGroupArtistCredits credit
      JOIN AlbumEditions e ON e.release_group_id = credit.release_group_id
      WHERE credit.release_group_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM ReleaseArtistCredits existing WHERE existing.edition_id = e.id
        )
    `).run(releaseGroup.id);
  }
}
