import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mb-credits-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let creditServiceModule: typeof import("./musicbrainz-artist-credit-service.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  creditServiceModule = await import("./musicbrainz-artist-credit-service.js");
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("credited release discovery adds visible unmonitored collaborators and preserves ordered album credits", async () => {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const originalGetActive = catalogProviderRegistry.getActive.bind(catalogProviderRegistry);
  catalogProviderRegistry.getActive = () => ({
    id: "test-catalog",
    getCreditedReleaseGroupsForArtist: async () => [{
      id: "4977de41-d626-41ea-ae29-b6ebb29843eb",
      title: "Happier",
      primaryType: "Single",
      secondaryTypes: [],
      artistCredits: [
        {
          artistId: "301b45a4-b8b9-410e-8344-4b4eaf96691a",
          name: "Marshmello",
          joinPhrase: " & ",
        },
        {
          artistId: "7808accb-6395-4b25-858c-678bbb73896b",
          name: "Bastille",
          joinPhrase: "",
        },
      ],
    }],
  }) as any;

  try {
    await creditServiceModule.MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist(
      "7808accb-6395-4b25-858c-678bbb73896b",
    );
  } finally {
    catalogProviderRegistry.getActive = originalGetActive;
  }

  const marshmello = dbModule.db.prepare(`
    SELECT metadata.name AS name,
           CASE WHEN membership.id IS NULL THEN 0 ELSE 1 END AS monitored,
           membership.library_origin AS library_origin
    FROM ArtistMetadata metadata
    LEFT JOIN LibraryArtists membership ON membership.artist_metadata_id = metadata.id
    WHERE metadata.mbid = ?
    LIMIT 1
  `).get("301b45a4-b8b9-410e-8344-4b4eaf96691a") as any;
  assert.equal(marshmello.name, "Marshmello");
  assert.equal(marshmello.monitored, 0);
  assert.equal(marshmello.library_origin, null);

  const album = dbModule.db.prepare("SELECT artist_mbid FROM Albums WHERE mbid = ?")
    .get("4977de41-d626-41ea-ae29-b6ebb29843eb") as any;
  assert.equal(album.artist_mbid, "301b45a4-b8b9-410e-8344-4b4eaf96691a");

  const artists = creditServiceModule.MusicBrainzArtistCreditService.getAlbumArtists(
    "4977de41-d626-41ea-ae29-b6ebb29843eb",
  );
  assert.deepEqual(
    artists.map((artist) => ({ id: artist.artistId, name: artist.name, joinPhrase: artist.joinPhrase })),
    [
      { id: "301b45a4-b8b9-410e-8344-4b4eaf96691a", name: "Marshmello", joinPhrase: " & " },
      { id: "7808accb-6395-4b25-858c-678bbb73896b", name: "Bastille", joinPhrase: "" },
    ],
  );

  const bastilleScope = dbModule.db.prepare(`
    SELECT artist_metadata_id, release_group_id
    FROM ArtistReleaseGroups
    WHERE artist_mbid = ? AND release_group_mbid = ?
  `).get("7808accb-6395-4b25-858c-678bbb73896b", "4977de41-d626-41ea-ae29-b6ebb29843eb") as {
    artist_metadata_id: number | null;
    release_group_id: number | null;
  };
  assert.ok(bastilleScope);
  assert.ok(bastilleScope.artist_metadata_id);
  assert.ok(bastilleScope.release_group_id);

  const integerCredits = dbModule.db.prepare(`
    SELECT canonical.mbid AS artist_mbid, credit.credited_name, credit.join_phrase, credit.ordinal
    FROM ReleaseGroupArtistCredits credit
    JOIN Albums release_group ON release_group.id = credit.release_group_id
    JOIN ArtistMetadata canonical ON canonical.id = credit.artist_id
    WHERE release_group.mbid = ?
    ORDER BY credit.ordinal ASC
  `).all("4977de41-d626-41ea-ae29-b6ebb29843eb") as Array<{
    artist_mbid: string;
    credited_name: string;
    join_phrase: string;
    ordinal: number;
  }>;
  assert.deepEqual(
    integerCredits.map((credit) => ({
      id: credit.artist_mbid,
      name: credit.credited_name,
      joinPhrase: credit.join_phrase,
      ordinal: credit.ordinal,
    })),
    [
      { id: "301b45a4-b8b9-410e-8344-4b4eaf96691a", name: "Marshmello", joinPhrase: " & ", ordinal: 0 },
      { id: "7808accb-6395-4b25-858c-678bbb73896b", name: "Bastille", joinPhrase: "", ordinal: 1 },
    ],
  );
});

test("ensurePrimaryScope writes integer credits and copies them onto later editions", () => {
  const { MusicBrainzArtistCreditService } = creditServiceModule;
  MusicBrainzArtistCreditService.ensureArtist("7808accb-6395-4b25-858c-678bbb73896b", "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run("rg-primary-scope", "7808accb-6395-4b25-858c-678bbb73896b", "Wild World", "Album");

  MusicBrainzArtistCreditService.ensurePrimaryScope(
    "rg-primary-scope",
    "7808accb-6395-4b25-858c-678bbb73896b",
    "Bastille",
  );

  const rgCredits = dbModule.db.prepare(`
    SELECT COUNT(*) AS n FROM ReleaseGroupArtistCredits credit
    JOIN Albums release_group ON release_group.id = credit.release_group_id
    WHERE release_group.mbid = ?
  `).get("rg-primary-scope") as { n: number };
  assert.equal(rgCredits.n, 1);

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?)
  `).run("edition-primary-scope", "rg-primary-scope", "7808accb-6395-4b25-858c-678bbb73896b", "Wild World");

  MusicBrainzArtistCreditService.materializeIntegerCreditsForReleaseGroup("rg-primary-scope");

  const editionCredits = dbModule.db.prepare(`
    SELECT COUNT(*) AS n FROM ReleaseArtistCredits credit
    JOIN AlbumEditions edition ON edition.id = credit.edition_id
    WHERE edition.mbid = ?
  `).get("edition-primary-scope") as { n: number };
  assert.equal(editionCredits.n, 1);
});

test("Servarr catalog without credited browse leaves credits empty instead of calling musicbrainz.org", async () => {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const originalGetActive = catalogProviderRegistry.getActive.bind(catalogProviderRegistry);
  catalogProviderRegistry.getActive = () => ({ id: "servarr-metadata" }) as any;
  try {
    const result = await creditServiceModule.MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist(
      "7808accb-6395-4b25-858c-678bbb73896b",
    );
    assert.deepEqual(result, { releaseGroups: 0, artists: 0, artistMbids: [] });
  } finally {
    catalogProviderRegistry.getActive = originalGetActive;
  }
});

test("syncCreditedReleaseGroupsForArtist skips Various Artists compilations and excluded release types before ingesting (#179)", async () => {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const { updateConfig } = await import("../config/config.js");
  updateConfig("filtering", {
    include_album: true,
    include_single: true,
    include_compilation: false,
    include_interview: false,
  });

  const bastilleMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const vaMbid = "89ad4ac3-39f7-470e-963a-56509c546377";
  const otherMbid = "99999999-9999-4999-8999-999999999999";

  const originalGetActive = catalogProviderRegistry.getActive.bind(catalogProviderRegistry);
  catalogProviderRegistry.getActive = () => ({
    id: "test-catalog",
    getCreditedReleaseGroupsForArtist: async () => [
      {
        id: "rg-va-comp-skip",
        title: "Now That's What I Call Music! 99",
        primaryType: "Album",
        secondaryTypes: ["Compilation"],
        artistCredits: [
          { artistId: vaMbid, name: "Various Artists", artistName: "Various Artists", joinPhrase: "" },
        ],
      },
      {
        id: "rg-va-plain-skip",
        title: "Various Artists Sampler",
        primaryType: "Album",
        secondaryTypes: [],
        artistCredits: [
          { artistId: vaMbid, name: "Various Artists", artistName: "Various Artists", joinPhrase: "" },
        ],
      },
      {
        id: "rg-excluded-interview-skip",
        title: "Radio Interview",
        primaryType: "Album",
        secondaryTypes: ["Interview"],
        artistCredits: [
          { artistId: otherMbid, name: "Interviewer", artistName: "Interviewer", joinPhrase: " & " },
          { artistId: bastilleMbid, name: "Bastille", artistName: "Bastille", joinPhrase: "" },
        ],
      },
      {
        id: "rg-included-collab-keep",
        title: "Included Collab Single",
        primaryType: "Single",
        secondaryTypes: [],
        artistCredits: [
          { artistId: otherMbid, name: "Interviewer", artistName: "Interviewer", joinPhrase: " & " },
          { artistId: bastilleMbid, name: "Bastille", artistName: "Bastille", joinPhrase: "" },
        ],
      },
    ],
  }) as any;

  try {
    const result = await creditServiceModule.MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist(
      bastilleMbid,
    );
    assert.equal(result.releaseGroups, 1);
  } finally {
    catalogProviderRegistry.getActive = originalGetActive;
  }

  assert.equal(dbModule.db.prepare("SELECT 1 FROM Albums WHERE mbid = 'rg-va-comp-skip'").get(), undefined);
  assert.equal(dbModule.db.prepare("SELECT 1 FROM Albums WHERE mbid = 'rg-va-plain-skip'").get(), undefined);
  assert.equal(dbModule.db.prepare("SELECT 1 FROM Albums WHERE mbid = 'rg-excluded-interview-skip'").get(), undefined);
  assert.ok(dbModule.db.prepare("SELECT 1 FROM Albums WHERE mbid = 'rg-included-collab-keep'").get());
  assert.equal(dbModule.db.prepare("SELECT 1 FROM ArtistMetadata WHERE mbid = ?").get(vaMbid), undefined);
});

test("a second credit sync writes only what changed and leaves an edition's own credits alone", async () => {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const originalGetActive = catalogProviderRegistry.getActive;
  const owner = "aaaaaaaa-0000-4000-8000-000000000001";
  const guest = "aaaaaaaa-0000-4000-8000-000000000002";
  const album = (id: string, title: string, guestName = "Guest") => ({
    id, title, primaryType: "Album", secondaryTypes: [],
    artistCredits: [
      { artistId: owner, name: "Owner", joinPhrase: " & " },
      { artistId: guest, name: guestName, joinPhrase: "" },
    ],
  });
  let catalogue = [album("credit-rg-1", "One"), album("credit-rg-2", "Two")];
  catalogProviderRegistry.getActive = () => ({
    id: "test-catalog", getCreditedReleaseGroupsForArtist: async () => catalogue,
  }) as any;
  const { db } = dbModule;
  const sync = async () => {
    const before = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const result = await creditServiceModule.MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist(guest);
    return { ...result, writes: (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n - before };
  };
  const editionCredits = (mbid: string) => (db.prepare(`
    SELECT credit.credited_name AS name FROM ReleaseArtistCredits credit
    JOIN AlbumEditions edition ON edition.id = credit.edition_id
    WHERE edition.mbid = ? ORDER BY credit.ordinal
  `).all(mbid) as Array<{ name: string }>).map((row) => row.name);

  try {
    await sync();
    const insertEdition = db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title) VALUES (?, 'credit-rg-1', ?, 'One')");
    insertEdition.run("credit-edition-same", owner);
    insertEdition.run("credit-edition-own", owner);
    db.prepare(`
      INSERT INTO ReleaseArtistCredits (edition_id, artist_id, ordinal, credited_name, join_phrase)
      SELECT edition.id, artist.id, 0, 'Owner alone', '' FROM AlbumEditions edition, ArtistMetadata artist
      WHERE edition.mbid = 'credit-edition-own' AND artist.mbid = ?
    `).run(owner);

    await sync();
    assert.deepEqual(editionCredits("credit-edition-same"), ["Owner", "Guest"], "a new edition gets the album's credits");
    assert.deepEqual(editionCredits("credit-edition-own"), ["Owner alone"]);

    const unchanged = await sync();
    assert.equal(unchanged.writes, 0);
    assert.equal(unchanged.releaseGroups, 2);
    assert.deepEqual(new Set(unchanged.artistMbids), new Set([owner, guest]));

    db.prepare("UPDATE ArtistMetadata SET name = ' ' WHERE mbid = ?").run(guest);
    await sync();
    assert.equal((db.prepare("SELECT name FROM ArtistMetadata WHERE mbid = ?").get(guest) as { name: string }).name, "Guest", "a blank name is filled in");

    catalogue = [album("credit-rg-1", "One", "The Guest"), album("credit-rg-2", "Two (retitled)")];
    await sync();
    assert.equal((db.prepare("SELECT title FROM Albums WHERE mbid = 'credit-rg-2'").get() as { title: string }).title, "Two (retitled)");
    assert.deepEqual(editionCredits("credit-edition-same"), ["Owner", "The Guest"]);
    assert.deepEqual(editionCredits("credit-edition-own"), ["Owner alone"]);
  } finally {
    catalogProviderRegistry.getActive = originalGetActive;
  }
});

test("resolveTrackArtistCredits prefers TrackArtistCredits, then RecordingArtistCredits, then legacy JSON, then fallback", () => {
  const { db } = dbModule;
  const { MusicBrainzArtistCreditService } = creditServiceModule;

  const insertArtist = db.prepare("INSERT INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, ?, ?) RETURNING id");
  const owner = insertArtist.get("res-owner-mbid", "Bastille", "Bastille") as { id: number };
  const guest = insertArtist.get("res-guest-mbid", "Afrojack", "Afrojack") as { id: number };
  const wrong = insertArtist.get("res-wrong-mbid", "Wrong Provider", "Wrong Provider") as { id: number };

  db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('res-rg', 'res-owner-mbid', ?, 'Res Album', 'Album')
  `).run(owner.id);
  const rg = db.prepare("SELECT id FROM Albums WHERE mbid = 'res-rg'").get() as { id: number };
  db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title)
    VALUES ('res-rel', 'res-rg', ?, 'res-owner-mbid', ?, 'Res Album')
  `).run(rg.id, owner.id);
  const rel = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'res-rel'").get() as { id: number };

  let nextPosition = 1;
  const makeTrack = (suffix: string, creditsJson: string | null) => {
    const rec = db.prepare(`
      INSERT INTO Recordings (mbid, artist_mbid, artist_metadata_id, title, credits)
      VALUES (?, 'res-owner-mbid', ?, ?, ?) RETURNING id
    `).get(`res-rec-${suffix}`, owner.id, `Track ${suffix}`, creditsJson) as { id: number };
    const trk = db.prepare(`
      INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, medium_position, position, title)
      VALUES (?, 'res-rel', ?, ?, ?, 1, ?, ?) RETURNING id
    `).get(`res-trk-${suffix}`, rel.id, `res-rec-${suffix}`, rec.id, nextPosition++, `Track ${suffix}`) as { id: number };
    return { trackId: trk.id, recordingId: rec.id };
  };

  const staleJson = JSON.stringify([{ id: wrong.id, name: "Wrong Provider", join_phrase: " feat. " }, { id: "stale-2", name: "Ghost", join_phrase: "" }]);
  const soloWithStaleJson = makeTrack("solo", staleJson);
  db.prepare("INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Bastille', '')")
    .run(soloWithStaleJson.trackId, owner.id);
  db.prepare("INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Wrong Provider', '')")
    .run(soloWithStaleJson.recordingId, wrong.id);

  const recOnlyWithStaleJson = makeTrack("rec-only", staleJson);
  db.prepare(`
    INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, 0, 'Bastille', ' feat. '), (?, ?, 1, 'AFROJACK', '')
  `).run(recOnlyWithStaleJson.recordingId, owner.id, recOnlyWithStaleJson.recordingId, guest.id);

  const jsonOnly = makeTrack("json-only", JSON.stringify([
    { id: "legacy-1", name: "Legacy Main", join_phrase: " & " },
    { artist: { id: "legacy-2", name: "Legacy Guest" }, joinphrase: "" },
  ]));
  const fallbackOnly = makeTrack("fallback", "{bad json");

  const resolved = MusicBrainzArtistCreditService.resolveTrackArtistCredits([
    { trackRowId: soloWithStaleJson.trackId, recordingRowId: soloWithStaleJson.recordingId, recordingCredits: staleJson, fallbackArtist: { id: "res-owner-mbid", name: "Bastille" } },
    { trackRowId: recOnlyWithStaleJson.trackId, recordingRowId: recOnlyWithStaleJson.recordingId, recordingCredits: staleJson, fallbackArtist: { id: "res-owner-mbid", name: "Bastille" } },
    { trackRowId: jsonOnly.trackId, recordingRowId: jsonOnly.recordingId, recordingCredits: JSON.stringify([{ id: "legacy-1", name: "Legacy Main", join_phrase: " & " }, { artist: { id: "legacy-2", name: "Legacy Guest" }, joinphrase: "" }]), fallbackArtist: { id: "res-owner-mbid", name: "Bastille" } },
    { trackRowId: fallbackOnly.trackId, recordingRowId: fallbackOnly.recordingId, recordingCredits: "{bad json", fallbackArtist: { id: "res-owner-mbid", name: "Bastille" } },
  ]);

  assert.deepEqual(resolved, [
    [{ id: "res-owner-mbid", name: "Bastille", join_phrase: "" }],
    [
      { id: "res-owner-mbid", name: "Bastille", join_phrase: " feat. " },
      { id: "res-guest-mbid", name: "AFROJACK", join_phrase: "" },
    ],
    [
      { id: "legacy-1", name: "Legacy Main", join_phrase: " & " },
      { id: "legacy-2", name: "Legacy Guest", join_phrase: "" },
    ],
    [{ id: "res-owner-mbid", name: "Bastille", join_phrase: "" }],
  ]);

  // Verify chunking across > 500 IDs still finds both first and last tracks.
  const manyIds = Array.from({ length: 505 }, (_, i) => i + 1_000_000);
  manyIds[0] = soloWithStaleJson.trackId;
  manyIds[504] = soloWithStaleJson.trackId;
  const map = MusicBrainzArtistCreditService.getTrackArtistCreditsMap(manyIds);
  assert.equal(map.get(soloWithStaleJson.trackId)?.[0]?.artistMbid, "res-owner-mbid");
});

test("credited-release-groups chunks writes into 25-item batches and skips lock when unchanged", async () => {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const originalGetActive = catalogProviderRegistry.getActive;
  const owner = "bbbbbbbb-0000-4000-8000-000000000001";
  const guest = "bbbbbbbb-0000-4000-8000-000000000002";
  const catalogue = Array.from({ length: 60 }, (_, index) => ({
    id: `chunk-credit-rg-${index}`,
    title: `Chunk Album ${index}`,
    primaryType: "Album",
    secondaryTypes: [],
    artistCredits: [
      { artistId: owner, name: "Chunk Owner", artistName: "Chunk Owner", joinPhrase: " & " },
      { artistId: guest, name: "Chunk Guest", artistName: "Chunk Guest", joinPhrase: "" },
    ],
  }));
  catalogProviderRegistry.getActive = () => ({
    id: "test-catalog",
    getCreditedReleaseGroupsForArtist: async () => catalogue,
  }) as any;

  try {
    captureSqliteWriteLockLabels(true);
    takeSqliteWriteLockLabels();
    await creditServiceModule.MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist(guest);
    const firstLabels = takeSqliteWriteLockLabels();
    assert.ok(
      firstLabels.filter((label) => label === "credited-release-groups").length >= 3,
      `expected >= 3 credited-release-groups chunks (1 artist + 3 album chunks), got: ${firstLabels.length}`,
    );

    takeSqliteWriteLockLabels();
    await creditServiceModule.MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist(guest);
    const secondLabels = takeSqliteWriteLockLabels();
    assert.equal(
      secondLabels.filter((label) => label === "credited-release-groups").length,
      0,
      `expected zero credited-release-groups locks when unchanged, got: ${secondLabels.join(", ")}`,
    );
  } finally {
    captureSqliteWriteLockLabels(false);
    catalogProviderRegistry.getActive = originalGetActive;
  }
});
