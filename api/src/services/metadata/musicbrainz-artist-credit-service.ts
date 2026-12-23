import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { getConfigSection } from "../config/config.js";
import type { CatalogArtistCreditReleaseGroup } from "../catalog/catalog-provider.js";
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
function ensureArtist(artist: MusicBrainzArtistCredit, _origin = "musicbrainz-credit"): void {
  const canonicalName = String(artist.artistName || "").trim() || null;
  const canonicalSort = String(artist.artistSortName || "").trim() || null;
  const seedName = canonicalName || artist.name;
  db.prepare(`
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
  `).run(artist.artistId, seedName, canonicalSort ?? seedName, canonicalName, canonicalName, canonicalSort);
}

function upsertScope(artistMbid: string, releaseGroupMbid: string, relationship: string): void {
  db.prepare(`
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
  `).run(artistMbid, releaseGroupMbid, relationship, releaseGroupMbid, artistMbid);
}

function integerCreditsForReleaseGroup(credits: MusicBrainzArtistCredit[]) {
  return credits.flatMap((credit, index) => {
    const artist = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?")
      .get(credit.artistId) as { id: number } | undefined;
    if (!artist) return [];
    return [{
      artistId: artist.id,
      ordinal: index,
      creditedName: credit.name,
      joinPhrase: credit.joinPhrase,
    }];
  });
}

const CREDIT_OWNER = { ReleaseGroupArtistCredits: "release_group_id", ReleaseArtistCredits: "edition_id" } as const;
type CreditTable = keyof typeof CREDIT_OWNER;

function replaceCredits(
  table: CreditTable,
  ownerId: number,
  credits: ReturnType<typeof integerCreditsForReleaseGroup>,
): void {
  db.prepare(`DELETE FROM ${table} WHERE ${CREDIT_OWNER[table]} = ?`).run(ownerId);
  const insert = db.prepare(`
    INSERT INTO ${table} (${CREDIT_OWNER[table]}, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const credit of credits) {
    insert.run(ownerId, credit.artistId, credit.ordinal, credit.creditedName, credit.joinPhrase || "");
  }
}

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

function replaceAlbumArtists(releaseGroupMbid: string, credits: MusicBrainzArtistCredit[]): void {
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = ?")
    .get(releaseGroupMbid) as { id: number } | undefined;
  const integerCredits = integerCreditsForReleaseGroup(credits);
  if (releaseGroup && integerCredits.length > 0) {
    // An edition can have credits of its own. Only those without any, or with
    // the album's previous ones, follow the album.
    const editions = db.prepare(`
      SELECT id FROM AlbumEditions
      WHERE (release_group_id = ? OR release_group_mbid = ?)
        AND ${storedCreditKeySql("ReleaseArtistCredits", "AlbumEditions.id")}
          IN ('[]', ${storedCreditKeySql("ReleaseGroupArtistCredits", "?")})
    `).all(releaseGroup.id, releaseGroupMbid, releaseGroup.id) as Array<{ id: number }>;
    replaceCredits("ReleaseGroupArtistCredits", releaseGroup.id, integerCredits);
    for (const edition of editions) {
      replaceCredits("ReleaseArtistCredits", edition.id, integerCredits);
    }
  }

  db.prepare("DELETE FROM AlbumArtists WHERE release_group_mbid = ?").run(releaseGroupMbid);
  const insert = db.prepare(`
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

  credits.forEach((credit, index) => {
    insert.run(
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

    // A prolific artist's credited catalogue is hundreds of release groups and
    // roughly ten statements each. Chunked, and taking the process-global gate
    // per chunk: concurrent refresh workers then queue asynchronously (rather
    // than blocking their threads in SQLite's busy handler, which stops their
    // lease heartbeats) *and* get to interleave, rather than waiting out one
    // artist's entire catalogue. Each release group is an idempotent upsert, so
    // committing between chunks is safe.
    await runGatedChunkedWrite(changed, ({ releaseGroupMbid, facts, credits }) => {
      for (const credit of credits) ensureArtist(credit);
      db.prepare(`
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
      `).run({ mbid: releaseGroupMbid, ...facts });

      replaceAlbumArtists(releaseGroupMbid, credits);
      credits.forEach((credit, index) => {
        upsertScope(credit.artistId, releaseGroupMbid, index === 0 ? "primary" : "album-credit");
      });
      upsertScope(artistMbid, releaseGroupMbid, "credited");
    }, 50, "credited-release-groups");

    return {
      releaseGroups: releaseGroupCount,
      artists: seenArtists.size,
      artistMbids: Array.from(seenArtists),
    };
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

    const rgCredits = db.prepare(`
      SELECT credit.artist_id, credit.ordinal, credit.credited_name, credit.join_phrase, credit.role,
             artist.mbid AS artist_mbid, artist.name AS artist_name
      FROM ReleaseGroupArtistCredits credit
      JOIN ArtistMetadata artist ON artist.id = credit.artist_id
      WHERE credit.release_group_id = ?
      ORDER BY credit.ordinal ASC
    `).all(releaseGroup.id) as Array<{
      artist_id: number;
      ordinal: number;
      credited_name: string;
      join_phrase: string;
      role: string | null;
      artist_mbid: string;
      artist_name: string;
    }>;

    // A release-group credit is the album credit, never the track/recording
    // credit. Only a single-artist release group seeds missing track/recording
    // credits (with the artist's canonical MusicBrainz name).
    if (rgCredits.length !== 1) return;
    const single = rgCredits[0];
    const normalizedMbid = String(single.artist_mbid || "").trim().toLowerCase();
    const normalizedName = String(single.artist_name || "").trim();
    if (
      !normalizedName
      || normalizedName.toLowerCase() === normalizedMbid
      || normalizedMbid === "89ad4ac3-39f7-470e-963a-56509c546377"
      || normalizedName.toLowerCase() === "various artists"
    ) {
      return;
    }

    // For a single-artist release group, seed only tracks/recordings that have
    // no credit yet, and always use the artist's canonical MusicBrainz name
    // (ArtistMetadata.name), never a release-group credited-as variant.
    db.prepare(`
      INSERT INTO RecordingArtistCredits (
        recording_id, artist_id, ordinal, credited_name, join_phrase, role
      )
      SELECT DISTINCT r.id, ?, 0, ?, '', ?
      FROM AlbumEditions e
      JOIN Tracks t ON t.album_edition_id = e.id
      JOIN Recordings r ON r.id = t.recording_id
      WHERE e.release_group_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM RecordingArtistCredits existing WHERE existing.recording_id = r.id
        )
    `).run(single.artist_id, normalizedName, single.role, releaseGroup.id);

    db.prepare(`
      INSERT INTO TrackArtistCredits (
        track_id, artist_id, ordinal, credited_name, join_phrase, role
      )
      SELECT t.id, ?, 0, ?, '', ?
      FROM AlbumEditions e
      JOIN Tracks t ON t.album_edition_id = e.id
      WHERE e.release_group_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM TrackArtistCredits existing WHERE existing.track_id = t.id
        )
    `).run(single.artist_id, normalizedName, single.role, releaseGroup.id);
  }
}
