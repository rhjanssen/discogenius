import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { CATALOG_DETAIL_BATCH_SIZE } from "../catalog/catalog-provider.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-servarr-metadata-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let servarrMetadataModule: typeof import("./servarr-metadata.js");
let originalFetch: typeof fetch;

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  servarrMetadataModule = await import("./servarr-metadata.js");
  originalFetch = globalThis.fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("syncReleaseGroup stores Servarr Metadata Server album detail release type fields", async () => {
  const { db } = dbModule;
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run("artist-mbid", "Bastille");

  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      id: "release-group-mbid",
      title: "MTV Unplugged - Live in London",
      type: "Album",
      secondarytypes: ["Live"],
      releasedate: "2023-04-22",
      disambiguation: "",
      images: [],
      Releases: [],
    }),
  })) as unknown as typeof fetch;

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("release-group-mbid", "artist-mbid");

  const releaseGroup = db.prepare(`
    SELECT title, primary_type, secondary_types, first_release_date
    FROM Albums
    WHERE mbid = ?
  `).get("release-group-mbid") as {
    title: string;
    primary_type: string;
    secondary_types: string;
    first_release_date: string;
  };

  assert.equal(releaseGroup.title, "MTV Unplugged - Live in London");
  assert.equal(releaseGroup.primary_type, "Album");
  assert.deepEqual(JSON.parse(releaseGroup.secondary_types), ["Live"]);
  assert.equal(releaseGroup.first_release_date, "2023-04-22");

  const rgCredits = db.prepare(`
    SELECT COUNT(*) AS n
    FROM ReleaseGroupArtistCredits credit
    JOIN Albums release_group ON release_group.id = credit.release_group_id
    WHERE release_group.mbid = ?
  `).get("release-group-mbid") as { n: number };
  assert.equal(rgCredits.n, 1);
});

test("syncReleaseGroup keeps the canonical Servarr Metadata Server album owner instead of the scanning artist", async () => {
  const { db } = dbModule;
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run("bastille-mbid", "Bastille");

  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      id: "happier-release-group",
      artistid: "marshmello-mbid",
      title: "Happier",
      type: "Single",
      secondarytypes: [],
      images: [],
      Releases: [],
    }),
  })) as unknown as typeof fetch;

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("happier-release-group", "bastille-mbid");

  const releaseGroup = db.prepare("SELECT artist_mbid FROM Albums WHERE mbid = ?")
    .get("happier-release-group") as { artist_mbid: string };
  assert.equal(releaseGroup.artist_mbid, "marshmello-mbid");
});

const DOOM_DAYS_PAYLOAD = {
  id: "rg-skip",
  title: "Doom Days",
  type: "Album",
  secondarytypes: [] as string[],
  releasedate: "2019-06-14",
  images: [] as unknown[],
  Releases: [
    {
      Id: "rel-1",
      Title: "Doom Days",
      Status: "Official",
      Country: ["GB"],
      Media: [{ Position: 1, Format: "Digital", Name: "" }],
      ReleaseDate: "2019-06-14",
      TrackCount: 1,
      Tracks: [
        {
          Id: "trk-1",
          RecordingId: "rec-1",
          TrackName: "Quarter Past Midnight",
          TrackNumber: "1",
          TrackPosition: 1,
          MediumNumber: 1,
          DurationMs: 200000,
        },
      ],
    },
  ],
};

function fetchReturning(payload: unknown): void {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => payload,
  })) as unknown as typeof fetch;
}

function resetCatalog(): void {
  const { db } = dbModule;
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run("artist-mbid", "Bastille");
}

test("artist hydration persists each bounded catalogue batch before fetching the next", async () => {
  resetCatalog();
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  const ids = Array.from({ length: CATALOG_DETAIL_BATCH_SIZE * 2 + 3 }, (_, index) => `batch-group-${index}`);
  let fetched = 0;
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroupDetails: async (batch: string[]) => {
      const persisted = dbModule.db.prepare("SELECT count(*) AS n FROM Albums WHERE mbid LIKE 'batch-group-%'").get() as { n: number };
      assert.equal(persisted.n, fetched, "previous batch must be reconciled before another fetch");
      assert.ok(batch.length <= CATALOG_DETAIL_BATCH_SIZE);
      fetched += batch.length;
      return batch.map((id) => ({ releaseGroupMbid: id, detail: { id, title: id, artistid: "artist-mbid", type: "Album", images: [], Releases: [] } }));
    },
  }) as any;
  try {
    await servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", [...ids, ids[0]]);
    assert.equal(fetched, ids.length);
    assert.deepEqual(dbModule.db.prepare("SELECT mbid FROM Albums ORDER BY id").all().map((row: any) => row.mbid), ids);
  } finally { catalogProviderRegistry.getActive = original; }
});

test("an unchanged album compares its stored credits only when the catalogue's credits changed", async () => {
  resetCatalog();
  const { db } = dbModule;
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  let composer = "Dan Smith";
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroupDetails: async () => [{ releaseGroupMbid: "rg-skip", detail: { ...DOOM_DAYS_PAYLOAD, artistid: "artist-mbid" } }],
    getRelationshipBundle: async (recordings: string[], releases: string[]) => ({
      queriedRecordingMbids: recordings,
      queriedReleaseMbids: releases,
      credits: [{
        scope: "recording", entityMbid: "rec-1", role: "composer", attribute: "",
        artistMbid: "composer-mbid", creditedName: composer, sortName: null, order: 0, mediumPosition: null,
      }],
      works: [],
    }),
  }) as any;
  const refresh = () => servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["rg-skip"]);
  const stored = () => db.prepare("SELECT credited_name FROM CatalogRelationshipCredits").pluck().all();
  try {
    await refresh();
    assert.deepEqual(stored(), ["Dan Smith"]);
    // A comparison would put the catalogue's name back, so a name that stays shows none was made.
    db.prepare("UPDATE CatalogRelationshipCredits SET credited_name = 'Marked'").run();
    await refresh();
    assert.deepEqual(stored(), ["Marked"]);
    composer = "Daniel Smith";
    await refresh();
    assert.deepEqual(stored(), ["Daniel Smith"]);
  } finally {
    catalogProviderRegistry.getActive = original;
  }
});

test("the credits of a batch of albums are asked for once, and each album keeps its own", async () => {
  resetCatalog();
  const { db } = dbModule;
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  const [release] = DOOM_DAYS_PAYLOAD.Releases;
  const album = (n: number) => ({
    ...DOOM_DAYS_PAYLOAD, id: `rg-${n}`, artistid: "artist-mbid",
    Releases: [{ ...release, Id: `rel-${n}`, Tracks: [{ ...release.Tracks[0], Id: `trk-${n}`, RecordingId: `rec-${n}` }] }],
  });
  const composers: Record<string, string> = { "rec-1": "Dan Smith", "rec-2": "Mark Crew" };
  let asked = 0;
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroupDetails: async () => [1, 2].map((n) => ({ releaseGroupMbid: `rg-${n}`, detail: album(n) })),
    getRelationshipBundle: async (recordings: string[], releases: string[]) => {
      asked++;
      return {
        queriedRecordingMbids: recordings, queriedReleaseMbids: releases, works: [],
        credits: recordings.map((entityMbid) => ({
          scope: "recording", entityMbid, role: "composer", attribute: "", artistMbid: `mbid-${composers[entityMbid]}`,
          creditedName: composers[entityMbid], sortName: null, order: 0, mediumPosition: null,
        })),
      };
    },
  }) as any;
  const refresh = () => servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["rg-1", "rg-2"]);
  const stored = () => db.prepare(`
    SELECT rec.mbid || ': ' || credit.credited_name FROM CatalogRelationshipCredits credit
    JOIN Recordings rec ON rec.id = credit.recording_id ORDER BY rec.mbid
  `).pluck().all();
  try {
    await refresh();
    assert.deepEqual(stored(), ["rec-1: Dan Smith", "rec-2: Mark Crew"]);
    assert.equal(asked, 1);
    composers["rec-2"] = "Mark E. Crew";
    db.prepare("UPDATE CatalogRelationshipCredits SET credited_name = 'Marked' WHERE credited_name = 'Dan Smith'").run();
    await refresh();
    assert.deepEqual(stored(), ["rec-1: Marked", "rec-2: Mark E. Crew"], "only the album whose credits changed is compared");
  } finally {
    catalogProviderRegistry.getActive = original;
  }
});

test("syncArtistReleaseGroups reports progress for each batch so long hydrations emit work", async () => {
  resetCatalog();
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  const ids = Array.from({ length: CATALOG_DETAIL_BATCH_SIZE * 3 }, (_, index) => `progress-group-${index}`);
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroupDetails: async (batch: string[]) => batch.map((id) => ({
      releaseGroupMbid: id,
      detail: { id, title: id, artistid: "artist-mbid", type: "Album", images: [], Releases: [] },
    })),
  }) as any;
  const progressCalls: Array<{ index: number; total: number }> = [];
  try {
    await servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ids, (index, total) => {
      progressCalls.push({ index, total });
    });
    assert.equal(progressCalls.length, 3);
    assert.deepEqual(progressCalls, [
      { index: 1, total: ids.length },
      { index: 1 + CATALOG_DETAIL_BATCH_SIZE, total: ids.length },
      { index: 1 + CATALOG_DETAIL_BATCH_SIZE * 2, total: ids.length },
    ]);
  } finally {
    catalogProviderRegistry.getActive = original;
  }
});

test("a failed later catalogue fetch preserves earlier batches and fails the refresh", async () => {
  resetCatalog();
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  const ids = Array.from({ length: CATALOG_DETAIL_BATCH_SIZE * 3 }, (_, index) => `partial-group-${index}`);
  let calls = 0;
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroupDetails: async (batch: string[]) => {
      if (++calls === 2) throw new Error("catalogue read timed out");
      return batch.map((id) => ({ releaseGroupMbid: id, detail: { id, title: id, artistid: "artist-mbid", type: "Album", images: [], Releases: [] } }));
    },
  }) as any;
  try {
    await assert.rejects(servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ids), /catalogue read timed out/);
    assert.equal(calls, 2);
    const persisted = dbModule.db.prepare("SELECT mbid FROM Albums ORDER BY id").all().map((row: any) => row.mbid);
    assert.deepEqual(persisted, ids.slice(0, CATALOG_DETAIL_BATCH_SIZE));
  } finally { catalogProviderRegistry.getActive = original; }
});

test("Servarr metadata retries bounded transient responses and honors Retry-After", async () => {
  let calls = 0;
  const delays: number[] = [];
  const service = new servarrMetadataModule.ServarrMetadataService({
    maxAttempts: 3,
    requestConcurrency: 1,
    sleep: async (delayMs) => {
      delays.push(delayMs);
    },
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("temporarily unavailable", {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "Retry-After": "0.001" },
        });
      }
      return new Response(JSON.stringify({
        id: "artist-mbid",
        artistname: "Bastille",
        sortname: "Bastille",
        images: [],
        Albums: [],
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const artist = await service.getArtistInfo("artist-mbid");

  assert.equal(artist.id, "artist-mbid");
  assert.equal(calls, 2);
  assert.deepEqual(delays, [1]);
});

test("a hosted catalogue detail failure fails the refresh instead of silently omitting a group", async () => {
  resetCatalog();
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  catalogProviderRegistry.getActive = () => ({ getReleaseGroup: async () => { throw new Error("hosted detail unavailable"); } }) as any;
  try {
    await assert.rejects(servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["missing-group"]),
      /hosted detail unavailable/);
  } finally { catalogProviderRegistry.getActive = original; }
});

test("one album that gets no answer is asked again, and does not cost the artist its refresh", async () => {
  resetCatalog();
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  const down = new Set<string>();
  const service = new servarrMetadataModule.ServarrMetadataService({
    maxAttempts: 1,
    fetch: async (url) => {
      const id = String(url).split("/").pop()!;
      if (down.has(id)) return new Response("busy", { status: 503 });
      return new Response(JSON.stringify({ id, title: id, artistid: "artist-mbid", type: "Album", images: [], Releases: [] }));
    },
  });
  let afterFirst: (id: string) => void = () => undefined;
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroup: (id: string) => service.getAlbumInfo(id).finally(() => afterFirst(id)),
  }) as any;
  const refresh = () => servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["fast", "slow"]);
  const stored = () => dbModule.db.prepare("SELECT mbid FROM Albums ORDER BY mbid").pluck().all();
  try {
    down.add("slow");
    await assert.rejects(refresh, /503/, "an album that was never stored may not be missing in silence");
    assert.deepEqual(stored(), ["fast"]);

    afterFirst = (id) => { down.delete(id); };
    await refresh();
    assert.deepEqual(stored(), ["fast", "slow"]);

    afterFirst = () => undefined;
    down.add("slow");
    await refresh();
    assert.deepEqual(stored(), ["fast", "slow"]);
  } finally { catalogProviderRegistry.getActive = original; }
});

test("interrupted catalogue track chunks remain incomplete and the same payload repairs them on retry", async () => {
  resetCatalog();
  const { db } = dbModule;
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const original = catalogProviderRegistry.getActive;
  const payload = {
    ...DOOM_DAYS_PAYLOAD,
    Releases: [{ ...DOOM_DAYS_PAYLOAD.Releases[0], TrackCount: 50,
      Tracks: Array.from({ length: 50 }, (_, index) => ({
        ...DOOM_DAYS_PAYLOAD.Releases[0].Tracks[0], Id: `interrupted-track-${index}`,
        RecordingId: `interrupted-recording-${index}`, TrackPosition: index + 1, TrackNumber: String(index + 1),
      })),
    }, { ...DOOM_DAYS_PAYLOAD.Releases[0], Id: "rel-interrupted", TrackCount: 1,
      Tracks: [{ ...DOOM_DAYS_PAYLOAD.Releases[0].Tracks[0], Id: "interrupted-track-50", RecordingId: "interrupted-recording-50" }],
    }],
  };
  catalogProviderRegistry.getActive = () => ({
    getReleaseGroupDetails: async () => [{ releaseGroupMbid: "rg-skip", detail: payload }],
  }) as any;
  db.exec(`CREATE TEMP TRIGGER interrupt_catalogue_chunk BEFORE INSERT ON Tracks
    WHEN NEW.mbid = 'interrupted-track-50' BEGIN SELECT RAISE(ABORT, 'simulated catalogue interruption'); END`);
  try {
    await assert.rejects(servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["rg-skip"]),
      /simulated catalogue interruption/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM Tracks").get() as { n: number }).n, 50);
    assert.equal((db.prepare("SELECT content_hash FROM Albums WHERE mbid = 'rg-skip'").get() as { content_hash: string | null }).content_hash, null,
      "partial tracks must not be marked as a complete catalogue payload");
    db.exec("DROP TRIGGER interrupt_catalogue_chunk");
    await servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["rg-skip"]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM Tracks").get() as { n: number }).n, 51);
    assert.ok((db.prepare("SELECT content_hash FROM Albums WHERE mbid = 'rg-skip'").get() as { content_hash: string | null }).content_hash);
    const changes = db.prepare("SELECT total_changes() AS n").get();
    await servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["rg-skip"]);
    assert.deepEqual(db.prepare("SELECT total_changes() AS n").get(), changes, "a completed unchanged payload should remain a no-op");
    db.prepare("DELETE FROM Tracks WHERE mbid = 'interrupted-track-50'").run();
    await servarrMetadataModule.servarrMetadata.syncArtistReleaseGroups("artist-mbid", ["rg-skip"]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM Tracks").get() as { n: number }).n, 51,
      "a matching completion hash must not hide an absent child track");
  } finally {
    db.exec("DROP TRIGGER IF EXISTS interrupt_catalogue_chunk");
    catalogProviderRegistry.getActive = original;
  }
});

test("Servarr metadata does not retry permanent or malformed responses", async () => {
  let permanentCalls = 0;
  const permanent = new servarrMetadataModule.ServarrMetadataService({
    maxAttempts: 3,
    sleep: async () => {
      assert.fail("permanent failures must not back off");
    },
    fetch: async () => {
      permanentCalls += 1;
      return new Response("not found", { status: 404, statusText: "Not Found" });
    },
  });
  await assert.rejects(
    permanent.getArtistInfo("missing"),
    // Names the dependency, not just the status: command history has to say
    // which remote service broke, or the next import is undiagnosable.
    /Artist metadata: servarr-metadata returned HTTP 404 \(\/artist\/missing Not Found\)/,
  );
  assert.equal(permanentCalls, 1);

  let malformedCalls = 0;
  const malformed = new servarrMetadataModule.ServarrMetadataService({
    maxAttempts: 3,
    sleep: async () => {
      assert.fail("malformed successful responses must fail visibly without retrying");
    },
    fetch: async () => {
      malformedCalls += 1;
      return new Response("{not-json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await assert.rejects(
    malformed.getArtistInfo("malformed"),
    /returned malformed JSON/,
  );
  assert.equal(malformedCalls, 1);
});

test("Servarr metadata enforces its configured request concurrency", async () => {
  let active = 0;
  let maximumActive = 0;
  const service = new servarrMetadataModule.ServarrMetadataService({
    requestConcurrency: 2,
    maxAttempts: 1,
    fetch: async (input) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      const url = new URL(String(input));
      return new Response(JSON.stringify({
        id: url.pathname.split("/").at(-1),
        artistname: "Synthetic",
        sortname: "Synthetic",
        images: [],
        Albums: [],
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  await Promise.all(
    Array.from({ length: 8 }, (_, index) => service.getArtistInfo(`artist-${index}`)),
  );

  assert.equal(maximumActive, 2);
});

test("syncReleaseGroup skips rewriting an unchanged release group (diff-reconcile)", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning(DOOM_DAYS_PAYLOAD);

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  // Mutate stored values; an unchanged re-sync must NOT overwrite them.
  db.prepare("UPDATE Albums SET title = 'SENTINEL' WHERE mbid = ?").run("rg-skip");
  db.prepare("UPDATE Tracks SET title = 'SENTINEL-TRACK' WHERE mbid = ?").run("trk-1");

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const rg = db.prepare("SELECT title FROM Albums WHERE mbid = ?").get("rg-skip") as { title: string };
  const trk = db.prepare("SELECT title FROM Tracks WHERE mbid = ?").get("trk-1") as { title: string };
  assert.equal(rg.title, "SENTINEL", "unchanged release group should be skipped, not rewritten");
  assert.equal(trk.title, "SENTINEL-TRACK", "unchanged tracklist should be skipped, not rewritten");
});

test("syncReleaseGroup rewrites when the remote payload changes", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning(DOOM_DAYS_PAYLOAD);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  db.prepare("UPDATE Albums SET title = 'SENTINEL' WHERE mbid = ?").run("rg-skip");

  fetchReturning({ ...DOOM_DAYS_PAYLOAD, title: "Doom Days (Deluxe)" });
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const rg = db.prepare("SELECT title FROM Albums WHERE mbid = ?").get("rg-skip") as { title: string };
  assert.equal(rg.title, "Doom Days (Deluxe)", "changed payload should rewrite the release group");
});

test("a changed album writes only the tracks, recordings and credits that changed", async () => {
  const { db } = dbModule;
  resetCatalog();
  const [release] = DOOM_DAYS_PAYLOAD.Releases;
  const [first] = release.Tracks;
  const second = { ...first, Id: "trk-2", RecordingId: "rec-2", TrackPosition: 2, TrackNumber: "2", TrackName: "Second" };
  const credits = (name: string) => [{ artistId: "guest-mbid", artistName: "Bastille", creditedName: name, joinPhrase: "" }];
  const payload = (rating: number, secondTitle: string) => ({
    ...DOOM_DAYS_PAYLOAD,
    rating: { Count: rating, Value: 8 },
    Releases: [{ ...release, ArtistCredits: credits("Bastille"), Tracks: [
      { ...first, ArtistCredits: credits("Bastille") },
      { ...second, TrackName: secondTitle, ArtistCredits: credits(secondTitle) },
    ] }],
  });
  const written = () => [
    ...db.prepare("SELECT mbid FROM Tracks WHERE updated_at > '2001-01-01' ORDER BY mbid").pluck().all(),
    ...db.prepare("SELECT mbid FROM Recordings WHERE updated_at > '2001-01-01' ORDER BY mbid").pluck().all(),
    ...db.prepare("SELECT mbid FROM ArtistMetadata WHERE mbid = 'guest-mbid' AND updated_at > '2001-01-01'").pluck().all(),
  ];
  db.exec("CREATE TEMP TABLE CreditWrites (name TEXT)");
  for (const table of ["ReleaseArtistCredits", "TrackArtistCredits", "RecordingArtistCredits"]) {
    db.exec(`CREATE TEMP TRIGGER count_${table} AFTER INSERT ON main.${table} BEGIN INSERT INTO CreditWrites VALUES (NEW.credited_name); END`);
  }
  const sync = async (rating: number, title: string) => {
    db.prepare("UPDATE Tracks SET updated_at = '2001-01-01'").run();
    db.prepare("UPDATE Recordings SET updated_at = '2001-01-01'").run();
    db.prepare("UPDATE ArtistMetadata SET updated_at = '2001-01-01'").run();
    db.prepare("DELETE FROM CreditWrites").run();
    fetchReturning(payload(rating, title));
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  };

  await sync(1, "Second");
  assert.notEqual(db.prepare("SELECT COUNT(*) FROM CreditWrites").pluck().get(), 0);
  await sync(2, "Second");
  assert.deepEqual(written(), []);
  assert.equal(db.prepare("SELECT COUNT(*) FROM CreditWrites").pluck().get(), 0);
  await sync(2, "Second (edit)");
  assert.deepEqual(written(), ["trk-2", "rec-2"]);
  assert.equal(db.prepare("SELECT title FROM Tracks WHERE mbid = 'trk-2'").pluck().get(), "Second (edit)");
  assert.deepEqual(db.prepare("SELECT credited_name FROM TrackArtistCredits ORDER BY track_id").pluck().all(), ["Bastille", "Second (edit)"]);
  assert.deepEqual(db.prepare("SELECT name FROM CreditWrites").pluck().all(), ["Second (edit)", "Second (edit)"]);
});

test("a guessed track credit is replaced by the published one, without rewriting the tracks", async () => {
  const { db } = dbModule;
  resetCatalog();
  const lead = { id: "artist-mbid", artistname: "Vic Mensa" };
  const [release] = DOOM_DAYS_PAYLOAD.Releases;
  const album = (track: object) => ({
    ...DOOM_DAYS_PAYLOAD, artists: [lead], Releases: [{ ...release, Tracks: [{ ...release.Tracks[0], ...track }] }],
  });
  const storeGuess = () => {
    db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES ('ye', 'Ye')").run();
    for (const table of ["TrackArtistCredits", "RecordingArtistCredits"]) {
      db.prepare(`UPDATE ${table} SET credited_name = 'Ye', artist_id = (SELECT id FROM ArtistMetadata WHERE mbid = 'ye')`).run();
    }
    db.prepare("UPDATE Albums SET content_hash = substr(content_hash, 1, instr(content_hash, ':') - 1)").run();
    db.prepare("UPDATE Tracks SET title = 'untouched'").run();
  };
  const sync = async (track: object) => {
    fetchReturning(album(track));
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    return ["TrackArtistCredits", "RecordingArtistCredits"].map((table) => (
      db.prepare(`SELECT credited_name || join_phrase FROM ${table} ORDER BY ordinal`).pluck().all().join("")
    ));
  };
  const full = [
    { artistId: "artist-mbid", artistName: "Vic Mensa", creditedName: "Vic Mensa", joinPhrase: " feat. " },
    { artistId: "ye", artistName: "Ye", creditedName: "Kanye West", joinPhrase: "" },
  ];

  assert.deepEqual(await sync({ ArtistId: lead.id }), ["Vic Mensa", "Vic Mensa"]);
  storeGuess();
  assert.deepEqual(await sync({ ArtistId: lead.id }), ["Vic Mensa", "Vic Mensa"]);
  assert.deepEqual(await sync({ ArtistId: lead.id, ArtistCredits: full }), ["Vic Mensa feat. Kanye West", "Vic Mensa feat. Kanye West"]);
  assert.deepEqual(await sync({ ArtistId: lead.id }), ["Vic Mensa feat. Kanye West", "Vic Mensa feat. Kanye West"]);
  assert.equal(db.prepare("SELECT title FROM Tracks").pluck().get(), "untouched");
});

test("syncReleaseGroup re-hydrates missing releases even when the hash matches", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning(DOOM_DAYS_PAYLOAD);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  // Child rows pruned but the RG hash still present: an identical re-sync must
  // repair the tracklist rather than skip on the stale hash.
  db.prepare("DELETE FROM AlbumEditions WHERE release_group_mbid = ?").run("rg-skip");
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const releaseCount = db.prepare("SELECT COUNT(*) AS count FROM AlbumEditions WHERE release_group_mbid = ?")
    .get("rg-skip") as { count: number };
  assert.equal(releaseCount.count, 1, "missing release should be re-hydrated despite a matching hash");
});

test("syncReleaseGroup persists recording ISRCs when the catalog source supplies them", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning({
    ...DOOM_DAYS_PAYLOAD,
    title: "Doom Days (ISRC)",
    artists: [{ id: "artist-mbid", artistname: "Bastille" }],
    Releases: [{
      ...DOOM_DAYS_PAYLOAD.Releases[0],
      Tracks: [{
        ...DOOM_DAYS_PAYLOAD.Releases[0].Tracks[0],
        ArtistId: "artist-mbid",
        Isrcs: ["GBUM71902200", "USUM70809583"],
        IsVideo: true,
      }],
    }],
  });

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const recording = db.prepare("SELECT isrcs, is_video, artist_mbid FROM Recordings WHERE mbid = ?")
    .get("rec-1") as { isrcs: string | null; is_video: number; artist_mbid: string | null };
  assert.equal(recording.isrcs, JSON.stringify(["GBUM71902200", "USUM70809583"]));
  assert.equal(recording.is_video, 1);
  assert.equal(recording.artist_mbid, "artist-mbid");

  const edition = () => servarrMetadataModule.servarrMetadata.getCachedReleaseGroupsForArtist("artist-mbid")
    .find((album) => album.mbid === "rg-skip")?.releases?.[0];
  assert.deepEqual(edition()?.isrcs, ["GBUM71902200", "USUM70809583"], "album matching sees the ISRCs of an edition");
  db.prepare("UPDATE Recordings SET isrcs = NULL WHERE mbid = 'rec-1'").run();
  assert.deepEqual(edition()?.isrcs, []);
  db.prepare("UPDATE Recordings SET isrcs = ? WHERE mbid = 'rec-1'").run(recording.isrcs);

  const creditCounts = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM ReleaseGroupArtistCredits credit
        JOIN Albums release_group ON release_group.id = credit.release_group_id
        WHERE release_group.mbid = ?) AS release_groups,
      (SELECT COUNT(*) FROM ReleaseArtistCredits credit
        JOIN AlbumEditions edition ON edition.id = credit.edition_id
        WHERE edition.mbid = 'rel-1') AS editions,
      (SELECT COUNT(*) FROM RecordingArtistCredits credit
        JOIN Recordings recording ON recording.id = credit.recording_id
        WHERE recording.mbid = 'rec-1') AS recordings,
      (SELECT COUNT(*) FROM TrackArtistCredits credit
        JOIN Tracks track ON track.id = credit.track_id
        WHERE track.mbid = 'trk-1') AS tracks
  `).get("rg-skip") as {
    release_groups: number;
    editions: number;
    recordings: number;
    tracks: number;
  };
  assert.equal(creditCounts.release_groups, 1);
  assert.equal(creditCounts.editions, 1);
  assert.equal(creditCounts.recordings, 1);
  assert.equal(creditCounts.tracks, 1);
  // A subsequent Servarr-shaped response omits ISRCs. It must retain every
  // code supplied by the MusicBrainz-local response, even when detail changes.
  fetchReturning({ ...DOOM_DAYS_PAYLOAD, title: "Doom Days (Servarr refresh)" });
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal((db.prepare("SELECT isrcs FROM Recordings WHERE mbid = ?").get("rec-1") as { isrcs: string }).isrcs,
    JSON.stringify(["GBUM71902200", "USUM70809583"]));
});

test("syncReleaseGroup persists typed curated release-group fields from MusicBrainz-shaped detail", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning({
    ...DOOM_DAYS_PAYLOAD,
    links: [{ type: "official homepage", target: "https://example.com/doom-days" }],
    genres: ["indie pop"],
    aliases: ["Doom Days (album)"],
    rating: { Count: 10, Value: 7.5 },
    Releases: [{
      ...DOOM_DAYS_PAYLOAD.Releases[0],
      Label: ["Virgin EMI"],
    }],
  });

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const album = db.prepare("SELECT links, genres, aliases, ratings FROM Albums WHERE mbid = ?")
    .get("rg-skip") as { links: string; genres: string; aliases: string; ratings: string };
  assert.deepEqual(JSON.parse(album.links), [{ type: "official homepage", target: "https://example.com/doom-days" }]);
  assert.deepEqual(JSON.parse(album.genres), ["indie pop"]);
  assert.deepEqual(JSON.parse(album.aliases), ["Doom Days (album)"]);
  assert.deepEqual(JSON.parse(album.ratings), { Count: 10, Value: 7.5 });

  const rel = db.prepare("SELECT label FROM AlbumEditions WHERE mbid = ?")
    .get("rel-1") as { label: string };
  assert.deepEqual(JSON.parse(rel.label), ["Virgin EMI"]);
});

test("syncArtist skips rewriting an unchanged artist (diff-reconcile)", async () => {
  const { db } = dbModule;
  resetCatalog();
  const artistPayload = {
    id: "artist-mbid",
    artistname: "Bastille",
    sortname: "Bastille",
    images: [] as unknown[],
    Albums: [{ Id: "rg-a", Title: "Bad Blood", Type: "Album" }],
  };
  fetchReturning(artistPayload);

  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");
  db.prepare("UPDATE ArtistMetadata SET name = 'SENTINEL' WHERE mbid = ?").run("artist-mbid");

  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");

  const artist = db.prepare("SELECT name FROM ArtistMetadata WHERE mbid = ?").get("artist-mbid") as { name: string };
  assert.equal(artist.name, "SENTINEL", "unchanged artist should be skipped, not rewritten");
});

test("an unchanged artist whose albums were cleaned up gets them back", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning({
    id: "artist-mbid",
    artistname: "Evanescence",
    sortname: "Evanescence",
    images: [] as unknown[],
    Albums: [{ Id: "rg-a", Title: "Fallen", Type: "Album" }, { Id: "rg-b", Title: "Synthesis", Type: "Album" }],
  });
  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");
  db.prepare("DELETE FROM Albums WHERE mbid = 'rg-a'").run();

  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");

  assert.deepEqual(db.prepare("SELECT title FROM Albums ORDER BY title").pluck().all(), ["Fallen", "Synthesis"]);
});

test("refresh with ASIN removed clears it, and a payload that omits ASIN keeps it", async () => {
  const { db } = dbModule;
  resetCatalog();
  const withAsin = {
    ...DOOM_DAYS_PAYLOAD,
    title: "Doom Days (asin)",
    Releases: [{
      ...DOOM_DAYS_PAYLOAD.Releases[0],
      CatalogNumbers: ["ABC-1"],
      Asin: "B000123456",
      Script: "Latn",
      Language: "eng",
    }],
  };
  fetchReturning(withAsin);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const read = () => db.prepare(`
    SELECT catalog_numbers, asin, script, language FROM AlbumEditions WHERE mbid = 'rel-1'
  `).get() as { catalog_numbers: string | null; asin: string | null; script: string | null; language: string | null };
  assert.deepEqual(read(), {
    catalog_numbers: JSON.stringify(["ABC-1"]),
    asin: "B000123456",
    script: "Latn",
    language: "eng",
  });

  fetchReturning({
    ...withAsin,
    title: "Doom Days (asin cleared)",
    Releases: [{
      ...withAsin.Releases[0],
      CatalogNumbers: [],
      Asin: null,
      Script: null,
      Language: null,
    }],
  });
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.deepEqual(read(), { catalog_numbers: null, asin: null, script: null, language: null });

  fetchReturning(withAsin);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const { CatalogNumbers: _catalog, Asin: _asin, Script: _script, Language: _language, ...withoutFields } = withAsin.Releases[0];
  fetchReturning({
    ...DOOM_DAYS_PAYLOAD,
    title: "Doom Days (ws without asin)",
    Releases: [withoutFields],
  });
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.deepEqual(read(), {
    catalog_numbers: JSON.stringify(["ABC-1"]),
    asin: "B000123456",
    script: "Latn",
    language: "eng",
  });
});

test("syncReleaseGroup populates curated release columns from the payload", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning(DOOM_DAYS_PAYLOAD);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const rel = db.prepare("SELECT country, label, media FROM AlbumEditions WHERE mbid = ?")
    .get("rel-1") as { country: string; label: string; media: string };
  assert.deepEqual(JSON.parse(rel.country), ["GB"]);
  assert.deepEqual(JSON.parse(rel.label), []);
  assert.deepEqual(JSON.parse(rel.media), [{ Position: 1, Format: "Digital", Name: "" }]);
});

test("syncArtist populates curated artist columns from the payload", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning({
    id: "artist-mbid",
    artistname: "Bastille",
    sortname: "Bastille",
    images: [],
    overview: "An English band",
    status: "active",
    links: [{ type: "apple", target: "https://music.apple.com/x" }],
    genres: ["indie pop"],
    artistaliases: ["BSTILLE"],
    oldids: ["old-1"],
    Albums: [],
  });

  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");

  const am = db.prepare(`
    SELECT overview, status, links, genres, aliases, old_foreign_ids
    FROM ArtistMetadata WHERE mbid = ?
  `).get("artist-mbid") as Record<string, string>;
  assert.equal(am.overview, "An English band");
  assert.equal(am.status, "active");
  assert.deepEqual(JSON.parse(am.links), [{ type: "apple", target: "https://music.apple.com/x" }]);
  assert.deepEqual(JSON.parse(am.genres), ["indie pop"]);
  assert.deepEqual(JSON.parse(am.aliases), ["BSTILLE"]);
  assert.deepEqual(JSON.parse(am.old_foreign_ids), ["old-1"]);
});

test("artist search ranks the substantial exact-name artist ahead of same-name collisions", async () => {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ([
      { id: "metal-band", artistname: "Bastille", type: "Group", Albums: [{ Id: "one" }] },
      {
        id: "indie-pop-band",
        artistname: "Bastille",
        type: "Group",
        Albums: Array.from({ length: 20 }, (_, index) => ({ Id: `album-${index}` })),
      },
    ]),
  })) as unknown as typeof fetch;

  const results = await servarrMetadataModule.servarrMetadata.searchForNewArtist("Bastille", 10);

  assert.deepEqual(results.map((artist) => artist.id), ["indie-pop-band", "metal-band"]);
});

test("syncArtist keeps an existing biography when the catalog payload has no overview", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning({
    id: "artist-mbid",
    artistname: "Bastille",
    sortname: "Bastille",
    images: [{ url: "https://example.test/poster.jpg", coverType: "Poster" }],
    overview: "Originally a solo project.",
    Albums: [],
  });
  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");

  fetchReturning({
    id: "artist-mbid",
    artistname: "Bastille",
    sortname: "Bastille, The",
    images: [{ url: "https://example.test/poster.jpg", coverType: "Poster" }],
    Albums: [],
  });
  await servarrMetadataModule.servarrMetadata.syncArtist("artist-mbid");

  const row = db.prepare("SELECT overview, sort_name FROM ArtistMetadata WHERE mbid = ?")
    .get("artist-mbid") as { overview: string; sort_name: string };
  assert.equal(row.overview, "Originally a solo project.");
  assert.equal(row.sort_name, "Bastille, The");
});

test("syncReleaseGroup keeps an existing overview when MusicBrainz sends none", async () => {
  const { db } = dbModule;
  resetCatalog();
  fetchReturning({
    ...DOOM_DAYS_PAYLOAD,
    overview: "A review of Doom Days.",
  });
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  fetchReturning({
    ...DOOM_DAYS_PAYLOAD,
    title: "Doom Days (Deluxe)",
  });
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const row = db.prepare("SELECT title, overview FROM Albums WHERE mbid = ?")
    .get("rg-skip") as { title: string; overview: string | null };
  assert.equal(row.title, "Doom Days (Deluxe)");
  assert.equal(row.overview, "A review of Doom Days.");
});

function twoTrackPayload() {
  const first = DOOM_DAYS_PAYLOAD.Releases[0].Tracks[0];
  return { ...DOOM_DAYS_PAYLOAD, Releases: [{ ...DOOM_DAYS_PAYLOAD.Releases[0], TrackCount: 2,
    Tracks: [{ ...first }, { ...first, Id: "trk-2", RecordingId: "rec-2", TrackPosition: 2, TrackNumber: "2" }],
  }] };
}

test('catalog refresh applies authoritative recording redirects without changing owned file identity', async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload();
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup('rg-skip', 'artist-mbid');
  const fileId = addOwnedTrack('trk-1');
  const original = payload.Releases[0].Tracks[0].RecordingId;
  const before = db.prepare('SELECT id,track_id,file_path FROM TrackFiles WHERE id=?').get(fileId);
  try {
    Object.assign(payload.Releases[0].Tracks[0], { RecordingId: 'redirect-target', OldRecordingIds: [original] });
    fetchReturning(payload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup('rg-skip', 'artist-mbid');
    assert.deepEqual(db.prepare('SELECT id,track_id,file_path FROM TrackFiles WHERE id=?').get(fileId), before);
    assert.equal(db.prepare('SELECT id FROM Recordings WHERE mbid=?').get(original), undefined);
    assert.equal((db.prepare('SELECT recording_mbid FROM Tracks WHERE mbid=?').get('trk-1') as {recording_mbid:string}).recording_mbid, 'redirect-target');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const changes = db.prepare('SELECT total_changes() AS n').get();
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup('rg-skip', 'artist-mbid');
    assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(), changes);
  } finally { db.prepare('DELETE FROM TrackFiles WHERE id=?').run(fileId); }
});

for (const recordingRedirect of [false,true]) test(`catalog occurrence replacement retains owned media with ${recordingRedirect ? 'redirected' : 'unchanged'} recording identity`, async () => {
  resetCatalog(); const {db}=dbModule; const payload=twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup('rg-skip','artist-mbid');
  const fileId=addOwnedTrack('trk-1');
  const before=db.prepare('SELECT id,track_id,file_path FROM TrackFiles WHERE id=?').get(fileId);
  const original=payload.Releases[0].Tracks[0].RecordingId;
  Object.assign(payload.Releases[0].Tracks[0],{Id:'trk-replaced',TrackPosition:7,
    ...(recordingRedirect ? {RecordingId:'rec-replaced',OldRecordingIds:[original]} : {})});
  try {
    fetchReturning(payload); await servarrMetadataModule.servarrMetadata.syncReleaseGroup('rg-skip','artist-mbid');
    assert.deepEqual(db.prepare('SELECT id,track_id,file_path FROM TrackFiles WHERE id=?').get(fileId),before);
    const owner=db.prepare('SELECT mbid,recording_mbid,position FROM Tracks WHERE id=(SELECT track_id FROM TrackFiles WHERE id=?)').get(fileId);
    assert.deepEqual(owner,{mbid:'trk-replaced',recording_mbid:recordingRedirect?'rec-replaced':original,position:7});
    assert.equal(db.prepare("SELECT id FROM Tracks WHERE mbid='trk-1'").get(),undefined);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    const changes=db.prepare('SELECT total_changes() AS n').get();
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup('rg-skip','artist-mbid');
    assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(),changes);
  } finally {db.prepare('DELETE FROM TrackFiles WHERE id=?').run(fileId);}
});

function redirectFixture() {
  const { db } = dbModule;
  const payload = twoTrackPayload();
  fetchReturning(payload);
  return { db, payload };
}

test("a merged recording that only another album has is merged with that album", async () => {
  resetCatalog();
  const { db } = dbModule;
  const album = (id: string, track: string, recording: string, oldIds: string[] = []) => {
    const release = DOOM_DAYS_PAYLOAD.Releases[0];
    return { ...DOOM_DAYS_PAYLOAD, id, Releases: [{ ...release, Id: `edition-${id}`, TrackCount: 1,
      Tracks: [{ ...release.Tracks[0], Id: track, RecordingId: recording, OldRecordingIds: oldIds }] }] };
  };
  const refresh = async (payload: ReturnType<typeof album>) => {
    fetchReturning(payload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup(payload.id, "artist-mbid");
  };
  await refresh(album("rg-other", "trk-other", "merged-away"));
  await refresh(album("rg-new", "trk-new", "merged-into", ["merged-away"]));
  await refresh(album("rg-other", "trk-other", "merged-into", ["merged-away"]));

  const recordings = db.prepare("SELECT mbid, recording_id FROM Tracks WHERE mbid IN ('trk-other', 'trk-new') ORDER BY mbid")
    .all() as Array<{ mbid: string; recording_id: number }>;
  assert.deepEqual(recordings.map((row) => row.mbid), ["trk-new", "trk-other"]);
  assert.equal(recordings[0].recording_id, recordings[1].recording_id);
  assert.equal(db.prepare("SELECT id FROM Recordings WHERE mbid = 'merged-away'").get(), undefined);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a preserved identity conflict leaves the release group incomplete instead of failing the refresh", async () => {
  resetCatalog();
  const { db, payload } = redirectFixture();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const original = payload.Releases[0].Tracks[0].RecordingId;
  db.prepare(
    "INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES ('redirect-target', 'Redirect target', 'artist-mbid', 1)",
  ).run();
  const before = db.prepare("SELECT recording_mbid FROM Tracks WHERE mbid = 'trk-1'").get();
  Object.assign(payload.Releases[0].Tracks[0], { RecordingId: "redirect-target", OldRecordingIds: [original] });
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.deepEqual(db.prepare("SELECT recording_mbid FROM Tracks WHERE mbid = 'trk-1'").get(), before);
  assert.ok(db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original));
  assert.equal((db.prepare("SELECT content_hash FROM Albums WHERE mbid = 'rg-skip'").get() as { content_hash: string | null }).content_hash, null);
});

test("catalog refresh relocates video artwork on a recording redirect and commits the rest of the edition", async () => {
  resetCatalog();
  const { db, payload } = redirectFixture();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const original = payload.Releases[0].Tracks[0].RecordingId;
  const source = db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original) as { id: number };
  db.prepare("INSERT INTO ArtworkSources(cover_entity,entity_id,cover_type,source_url) VALUES('Video',?,'cover','https://example.test/radiohead.jpg')").run(String(source.id));
  db.prepare("INSERT INTO ArtworkLibraryLinks(cover_entity,entity_id,cover_type,file_path,content_hash) VALUES('Video',?,'cover','/library/radiohead-cover.jpg','hash-live')").run(String(source.id));
  Object.assign(payload.Releases[0].Tracks[0], { RecordingId: "redirect-target", OldRecordingIds: [original] });
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const target = db.prepare("SELECT id FROM Recordings WHERE mbid = 'redirect-target'").get() as { id: number };
  assert.equal(db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original), undefined);
  assert.deepEqual(db.prepare("SELECT entity_id,source_url FROM ArtworkSources WHERE cover_entity='Video'").get(), {
    entity_id: String(target.id),
    source_url: "https://example.test/radiohead.jpg",
  });
  assert.deepEqual(db.prepare("SELECT entity_id,file_path FROM ArtworkLibraryLinks WHERE cover_entity='Video'").get(), {
    entity_id: String(target.id),
    file_path: "/library/radiohead-cover.jpg",
  });
  assert.equal((db.prepare("SELECT recording_mbid FROM Tracks WHERE mbid='trk-2'").get() as { recording_mbid: string }).recording_mbid, "rec-2");
  assert.notEqual((db.prepare("SELECT content_hash FROM Albums WHERE mbid='rg-skip'").get() as { content_hash: string | null }).content_hash, null);
});

test("catalog refresh resolves colliding relations, matches, and video selections and stamps content_hash", async () => {
  resetCatalog();
  const { db, payload } = redirectFixture();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const original = payload.Releases[0].Tracks[0].RecordingId;
  const source = db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original) as { id: number };
  db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid) VALUES ('other-rec', 'Other', 'artist-mbid')").run();
  const other = db.prepare("SELECT id FROM Recordings WHERE mbid = 'other-rec'").get() as { id: number };
  db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid) VALUES ('redirect-target', 'Redirect Target', 'artist-mbid')").run();
  const target = db.prepare("SELECT id FROM Recordings WHERE mbid = 'redirect-target'").get() as { id: number };
  db.prepare(`INSERT INTO RecordingRelations (source_recording_id, target_recording_id, source_foreign_recording_id, target_foreign_recording_id, relation_type)
    VALUES (?, ?, ?, 'other-rec', 'version'), (?, ?, 'redirect-target', 'other-rec', 'version')`).run(source.id, other.id, original, target.id, other.id);
  db.prepare("UPDATE Recordings SET is_video=1 WHERE id IN (?, ?)").run(source.id, target.id);
  db.prepare("INSERT INTO ProviderItems (id, provider, entity_type, provider_id) VALUES (50, 'tidal', 'video', 'vid-collision')").run();
  db.prepare(`INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (50, ?, 'accepted', 'manual', 1, 'test', 1), (50, ?, 'accepted', 'automatic', 1, 'test', 1)`).run(source.id, target.id);
  const videoLib = db.prepare("SELECT id FROM Libraries WHERE name = 'Video'").get() as { id: number };
  db.prepare(`INSERT INTO LibraryVideos (library_id, video_recording_id, selection_mode, placement_mode, placement_selection_mode)
    VALUES (?, ?, 'auto', 'separated', 'auto'), (?, ?, 'auto', 'separated', 'auto')`).run(videoLib.id, source.id, videoLib.id, target.id);
  Object.assign(payload.Releases[0].Tracks[0], { RecordingId: "redirect-target", OldRecordingIds: [original] });
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal(db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original), undefined);
  assert.equal((db.prepare("SELECT recording_mbid FROM Tracks WHERE mbid='trk-1'").get() as { recording_mbid: string }).recording_mbid, "redirect-target");
  assert.equal((db.prepare("SELECT count(*) as count FROM RecordingRelations WHERE relation_type='version'").get() as { count: number }).count, 1);
  assert.equal((db.prepare("SELECT count(*) as count FROM ProviderVideoMatches WHERE provider_video_item_id=50").get() as { count: number }).count, 1);
  assert.equal((db.prepare("SELECT count(*) as count FROM LibraryVideos WHERE library_id=?").get(videoLib.id) as { count: number }).count, 1);
  assert.notEqual((db.prepare("SELECT content_hash FROM Albums WHERE mbid='rg-skip'").get() as { content_hash: string | null }).content_hash, null);
});

test("differing derived recording credits do not block a MusicBrainz recording merge", async () => {
  resetCatalog();
  const { db, payload } = redirectFixture();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const original = payload.Releases[0].Tracks[0].RecordingId;
  const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'").get() as { id: number }).id;
  const source = db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original) as { id: number };
  const targetId = Number(db.prepare(
    "INSERT INTO Recordings (mbid, title, artist_mbid) VALUES ('redirect-target', 'Redirect target', 'artist-mbid')",
  ).run().lastInsertRowid);
  db.prepare("DELETE FROM RecordingArtistCredits WHERE recording_id = ?").run(source.id);
  db.prepare("INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name) VALUES (?, ?, 0, 'Source credit')").run(source.id, artistId);
  db.prepare("INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name) VALUES (?, ?, 0, 'Other credit')").run(targetId, artistId);
  Object.assign(payload.Releases[0].Tracks[0], { RecordingId: "redirect-target", OldRecordingIds: [original] });
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.deepEqual(db.prepare("SELECT recording_mbid FROM Tracks WHERE mbid = 'trk-1'").get(), { recording_mbid: "redirect-target" });
  assert.equal(db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(original), undefined);
  assert.notEqual((db.prepare("SELECT content_hash FROM Albums WHERE mbid = 'rg-skip'").get() as { content_hash: string | null }).content_hash, null);
  assert.deepEqual(db.prepare("SELECT credited_name FROM RecordingArtistCredits WHERE recording_id = ?").all(targetId), [{ credited_name: "Other credit" }]);
});

function addOwnedTrack(trackMbid: string): number {
  const { db } = dbModule;
  return Number(db.prepare(`INSERT INTO TrackFiles(artist_metadata_id, track_id, canonical_track_mbid, file_path, relative_path, filename, extension, library_root, file_type)
    SELECT (SELECT id FROM ArtistMetadata WHERE mbid='artist-mbid'), id, mbid, '/library/owned.flac', 'owned.flac', 'owned.flac', 'flac', '/library', 'track'
    FROM Tracks WHERE mbid=?`).run(trackMbid).lastInsertRowid);
}

test("a file and a stored match go along when MusicBrainz links their track to another recording", async () => {
  resetCatalog(); const { db } = dbModule;
  const payload = twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const fileId = addOwnedTrack("trk-1");
  db.prepare(`UPDATE TrackFiles SET (recording_id, canonical_recording_mbid) =
    (SELECT recording_id, recording_mbid FROM Tracks WHERE id = TrackFiles.track_id) WHERE id = ?`).run(fileId);
  const itemId = db.prepare(`INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('tidal', 'track', 'relinked', 'One', 'available')`).run().lastInsertRowid;
  db.prepare(`INSERT INTO ProviderTrackMatches (provider_track_item_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    SELECT ?, id, recording_id, 'accepted', 'automatic', 1, 'test', 1 FROM Tracks WHERE mbid = 'trk-1'`).run(itemId);
  const recordings = () => db.prepare(`SELECT file_recording.mbid AS file, file.canonical_recording_mbid AS file_mbid, match_recording.mbid AS match
    FROM TrackFiles file JOIN Recordings file_recording ON file_recording.id = file.recording_id
    JOIN ProviderTrackMatches match ON match.provider_track_item_id = ? JOIN Recordings match_recording ON match_recording.id = match.recording_id
    WHERE file.id = ?`).get(itemId, fileId);
  try {
    payload.Releases[0].Tracks[0].RecordingId = "rec-other-take";
    fetchReturning(payload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    assert.deepEqual(recordings(), { file: "rec-other-take", file_mbid: "rec-other-take", match: "rec-other-take" });

    const [first, second] = payload.Releases[0].Tracks;
    [first.RecordingId, second.RecordingId] = [second.RecordingId, first.RecordingId];
    fetchReturning(payload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    assert.deepEqual(recordings(), { file: "rec-other-take", file_mbid: "rec-other-take", match: first.RecordingId }, "the file still holds the recording it had");
  } finally {
    db.prepare("DELETE FROM TrackFiles WHERE id=?").run(fileId);
    db.prepare("DELETE FROM ProviderItems WHERE id=?").run(itemId);
  }
});

test("catalog track position swaps preserve integer identity and owned file references", async () => {
  resetCatalog(); const { db } = dbModule;
  const payload = twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const before = db.prepare("SELECT id,mbid FROM Tracks ORDER BY mbid").all();
  addOwnedTrack("trk-1");
  try {
    payload.Releases[0].Tracks[0].TrackPosition = 2;
    payload.Releases[0].Tracks[1].TrackPosition = 1;
    fetchReturning(payload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    assert.deepEqual(db.prepare("SELECT id,mbid FROM Tracks ORDER BY mbid").all(), before);
    assert.deepEqual(db.prepare("SELECT mbid,position FROM Tracks ORDER BY position").all(), [{ mbid: "trk-2", position: 1 }, { mbid: "trk-1", position: 2 }]);
    assert.equal((db.prepare("SELECT mbid FROM Tracks WHERE id=(SELECT track_id FROM TrackFiles WHERE file_path='/library/owned.flac')").get() as { mbid: string }).mbid, "trk-1");
    const changes = db.prepare("SELECT total_changes() AS n").get();
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    assert.deepEqual(db.prepare("SELECT total_changes() AS n").get(), changes);
  } finally { db.prepare("DELETE FROM TrackFiles WHERE file_path='/library/owned.flac'").run(); }
});

test("identical duplicate catalog occurrences normalize once and retain a no-write repeat", async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload();
  payload.Releases[0].Tracks.push({ ...payload.Releases[0].Tracks[0] });
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal((db.prepare("SELECT count(*) AS n FROM Tracks WHERE release_mbid='rel-1'").get() as { n: number }).n, 2);
  const changes = db.prepare("SELECT total_changes() AS n").get();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.deepEqual(db.prepare("SELECT total_changes() AS n").get(), changes);
});

test("catalog track moves between editions preserve integer identity", async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const before = db.prepare("SELECT id FROM Tracks WHERE mbid='trk-1'").get();
  const moved = { ...payload, Releases: [{ ...payload.Releases[0], Id: "rel-moved", Tracks: [payload.Releases[0].Tracks[0]] }] };
  fetchReturning(moved);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.deepEqual(db.prepare("SELECT id FROM Tracks WHERE mbid='trk-1'").get(), before);
  const row = db.prepare("SELECT release_mbid, album_edition_id FROM Tracks WHERE mbid='trk-1'").get() as { release_mbid: string; album_edition_id: number };
  assert.equal(row.release_mbid, "rel-moved");
  assert.equal(row.album_edition_id, (db.prepare("SELECT id FROM AlbumEditions WHERE mbid='rel-moved'").get() as { id: number }).id);
});

for (const reverse of [false, true]) test(`catalog cross-edition exchanges preserve owned identities with ${reverse ? "reversed" : "original"} source order`, async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload();
  payload.Releases = [
    { ...payload.Releases[0], Tracks: [payload.Releases[0].Tracks[0]] },
    { ...payload.Releases[0], Id: "rel-2", Tracks: [{ ...payload.Releases[0].Tracks[1], TrackPosition: 1 }] },
  ];
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const before = db.prepare("SELECT id,mbid FROM Tracks ORDER BY mbid").all();
  addOwnedTrack("trk-1");
  try {
    const first = payload.Releases[0].Tracks;
    payload.Releases[0].Tracks = payload.Releases[1].Tracks;
    payload.Releases[1].Tracks = first;
    if (reverse) payload.Releases.reverse();
    fetchReturning(payload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    assert.deepEqual(db.prepare("SELECT id,mbid FROM Tracks ORDER BY mbid").all(), before);
    assert.deepEqual(db.prepare("SELECT mbid,release_mbid,position FROM Tracks ORDER BY mbid").all(), [
      { mbid: "trk-1", release_mbid: "rel-2", position: 1 },
      { mbid: "trk-2", release_mbid: "rel-1", position: 1 },
    ]);
    assert.equal((db.prepare("SELECT mbid FROM Tracks WHERE id=(SELECT track_id FROM TrackFiles WHERE file_path='/library/owned.flac')").get() as { mbid: string }).mbid, "trk-1");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const changes = db.prepare("SELECT total_changes() AS n").get();
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    assert.deepEqual(db.prepare("SELECT total_changes() AS n").get(), changes);
  } finally { db.prepare("DELETE FROM TrackFiles WHERE file_path='/library/owned.flac'").run(); }
});

test("catalog refresh detaches an inline LibraryVideos placement from an obsolete track and commits the edition", async () => {
  resetCatalog();
  const { db } = dbModule;
  const payload = twoTrackPayload();
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const track = db.prepare("SELECT id FROM Tracks WHERE mbid='trk-1'").get() as { id: number };
  const videoId = Number(db.prepare("INSERT INTO Recordings(mbid,title,is_video,artist_mbid) VALUES('video-rec','Video',1,'artist-mbid')").run().lastInsertRowid);
  const videoLibrary = db.prepare("SELECT id FROM Libraries WHERE name='Video'").get() as { id: number } | undefined;
  const audioLibrary = db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").get() as { id: number };
  db.prepare(`INSERT INTO LibraryVideos(library_id,video_recording_id,selection_mode,placement_mode,placement_library_id,inline_track_id,inline_slot,placement_selection_mode)
    VALUES(?,?, 'manual','inline',?,?,'video','manual')`).run(videoLibrary?.id ?? audioLibrary.id, videoId, audioLibrary.id, track.id);
  const corrected = { ...payload, Releases: [{ ...payload.Releases[0], TrackCount: 1, Tracks: [{ ...payload.Releases[0].Tracks[1], TrackPosition: 1 }] }] };
  fetchReturning(corrected);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal(db.prepare("SELECT id FROM Tracks WHERE mbid='trk-1'").get(), undefined);
  assert.deepEqual(db.prepare("SELECT video_recording_id,placement_mode,inline_track_id FROM LibraryVideos").get(), {
    video_recording_id: videoId, placement_mode: "separated", inline_track_id: null,
  });
  assert.equal((db.prepare("SELECT position FROM Tracks WHERE mbid='trk-2'").get() as { position: number }).position, 1);
  assert.notEqual((db.prepare("SELECT content_hash FROM Albums WHERE mbid='rg-skip'").get() as { content_hash: string | null }).content_hash, null);
});

for (const owned of [false, true]) test(`catalog position replacement ${owned ? "leaves an edition alone while a file holds its obsolete track" : "removes only unreferenced obsolete catalog rows"}`, async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const before = db.prepare("SELECT id FROM Tracks WHERE mbid='trk-2'").get();
  if (owned) addOwnedTrack("trk-1");
  const corrected = { ...payload, Releases: [{ ...payload.Releases[0], TrackCount: 1, Tracks: [{ ...payload.Releases[0].Tracks[1], TrackPosition: 1 }] }] };
  fetchReturning(corrected);
  try {
    if (owned) {
      await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
      assert.equal((db.prepare("SELECT content_hash FROM Albums WHERE mbid='rg-skip'").get() as { content_hash: string | null }).content_hash, null, "a later refresh tries again");
      assert.equal((db.prepare("SELECT count(*) AS n FROM Tracks WHERE medium_position<0 OR position<0").get() as { n: number }).n, 0);
      assert.equal((db.prepare("SELECT position FROM Tracks WHERE mbid='trk-2'").get() as { position: number }).position, 2);
      assert.ok(db.prepare("SELECT track_id FROM TrackFiles WHERE file_path='/library/owned.flac'").get());
    } else {
      await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
      assert.equal(db.prepare("SELECT id FROM Tracks WHERE mbid='trk-1'").get(), undefined);
      assert.deepEqual(db.prepare("SELECT id FROM Tracks WHERE mbid='trk-2'").get(), before);
      assert.equal((db.prepare("SELECT position FROM Tracks WHERE mbid='trk-2'").get() as { position: number }).position, 1);
    }
  } finally { db.prepare("DELETE FROM TrackFiles WHERE file_path='/library/owned.flac'").run(); }
});

test("a file follows its recording when MusicBrainz moves the track to a second disc that is already on record", async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload(); fetchReturning(payload);
  const release = payload.Releases[0]; const [first, second] = release.Tracks;
  const moved = { ...second, Id: "trk-2-disc-2", MediumNumber: 2, TrackPosition: 1, TrackNumber: "1" };
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const fileId = addOwnedTrack("trk-2");
  try {
    for (const Tracks of [[first, second, moved], [first, moved]]) {
      fetchReturning({ ...payload, Releases: [{ ...release, TrackCount: Tracks.length, Tracks }] });
      await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
    }
    assert.deepEqual(db.prepare("SELECT mbid,medium_position,position FROM Tracks ORDER BY medium_position,position").all(), [
      { mbid: "trk-1", medium_position: 1, position: 1 }, { mbid: "trk-2-disc-2", medium_position: 2, position: 1 },
    ]);
    assert.deepEqual(db.prepare(`SELECT track.mbid,file.canonical_track_mbid AS canonical FROM TrackFiles file JOIN Tracks track ON track.id=file.track_id
      WHERE file.id=?`).get(fileId), { mbid: "trk-2-disc-2", canonical: "trk-2-disc-2" });
    assert.notEqual((db.prepare("SELECT content_hash FROM Albums WHERE mbid='rg-skip'").get() as { content_hash: string | null }).content_hash, null);
  } finally { db.prepare("DELETE FROM TrackFiles WHERE id=?").run(fileId); }
});

test("catalog edition rewrite rolls back staged positions if a later track write fails", async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const before = db.prepare("SELECT id,mbid,position FROM Tracks ORDER BY mbid").all();
  payload.Releases[0].Tracks[0].TrackPosition = 2; payload.Releases[0].Tracks[1].TrackPosition = 1;
  fetchReturning(payload);
  db.exec("CREATE TEMP TRIGGER reject_catalog_track BEFORE UPDATE ON Tracks WHEN NEW.mbid='trk-2' AND NEW.position=1 BEGIN SELECT RAISE(ABORT,'test edition write failure'); END");
  try {
    await assert.rejects(servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid"), /test edition write failure/);
    assert.deepEqual(db.prepare("SELECT id,mbid,position FROM Tracks ORDER BY mbid").all(), before);
  } finally { db.exec("DROP TRIGGER reject_catalog_track"); }
});

test("unchanged catalog hash does not hide incorrect stored track positions", async () => {
  resetCatalog(); const { db } = dbModule; fetchReturning(DOOM_DAYS_PAYLOAD);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  db.prepare("UPDATE Tracks SET position=9 WHERE mbid='trk-1'").run();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal((db.prepare("SELECT position FROM Tracks WHERE mbid='trk-1'").get() as { position: number }).position, 1);
});

test("a new rating updates the album alone, and a new link of an edition nothing", async () => {
  resetCatalog(); const { db } = dbModule;
  const sync = async (change: object, link: string) => {
    const [release] = DOOM_DAYS_PAYLOAD.Releases;
    fetchReturning({ ...DOOM_DAYS_PAYLOAD, ...change, Releases: [{ ...release, ExternalUrls: [link] }] });
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  };
  const album = () => db.prepare("SELECT title, ratings FROM Albums WHERE mbid = 'rg-skip'").get();
  await sync({ rating: { Count: 1, Value: 8 } }, "https://example.org/1");
  db.prepare("UPDATE Tracks SET title = 'untouched'").run();

  await sync({ rating: { Count: 2, Value: 9 } }, "https://example.org/1");
  assert.deepEqual(album(), { title: "Doom Days", ratings: JSON.stringify({ Count: 2, Value: 9 }) });
  assert.equal(db.prepare("SELECT title FROM Tracks").pluck().get(), "untouched");

  const changes = db.prepare("SELECT total_changes()").pluck().get();
  await sync({ rating: { Count: 2, Value: 9 } }, "https://example.org/2");
  assert.equal(db.prepare("SELECT total_changes()").pluck().get(), changes);
});

test("an edition that MusicBrainz put under another album takes its choice, files and waiting download along", async () => {
  resetCatalog(); const { db } = dbModule;
  const sync = async (id: string) => {
    fetchReturning({ ...DOOM_DAYS_PAYLOAD, id, title: id });
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup(id, "artist-mbid");
  };
  await sync("rg-old");
  const ids = db.prepare("SELECT id AS edition, release_group_id AS album FROM AlbumEditions").get() as { edition: number; album: number };
  const library = db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").pluck().get();
  db.prepare("INSERT INTO LibraryAlbums(library_id,release_group_id,selection_mode,locked,decision,curation_version) VALUES(?,?,'manual',1,'user',1)").run(library, ids.album);
  db.prepare("INSERT INTO LibraryEditions(library_id,edition_id,selection_mode,curation_version) VALUES(?,?,'auto',1)").run(library, ids.edition);
  const artist = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid='artist-mbid'").pluck().get();
  db.prepare(`INSERT INTO TrackFiles(artist_metadata_id,library_id,release_group_id,album_edition_id,file_path,relative_path,library_root,filename,extension,file_type,canonical_release_group_mbid,canonical_release_mbid)
    VALUES(?,?,?,?,'/music/1.flac','1.flac','/music','1.flac','flac','track','rg-old','rel-1')`).run(artist, library, ids.album, ids.edition);
  const payload = JSON.stringify({ releaseMbid: "rel-1", releaseGroupMbid: "rg-old", albumId: "rg-old" });
  db.prepare("INSERT INTO DownloadQueue(ref_key,media_kind,command_name,edition_id,album_id,payload,queue_order) VALUES('moved','album','DownloadAlbum',?,'rg-old',?,1)").run(ids.edition, payload);
  const running = db.prepare("INSERT INTO commands(name,payload,status) VALUES('DownloadAlbum',?,'started')").run(payload).lastInsertRowid;
  const albums = () => ({
    edition: db.prepare("SELECT release_group_mbid FROM AlbumEditions").pluck().get(),
    file: db.prepare("SELECT album.mbid || '=' || file.canonical_release_group_mbid FROM TrackFiles file JOIN Albums album ON album.id=file.release_group_id").pluck().get(),
    waiting: db.prepare("SELECT album_id || '=' || json_extract(payload,'$.releaseGroupMbid') FROM DownloadQueue").pluck().get(),
    chosen: db.prepare(`SELECT album.mbid || ' ' || chosen.decision FROM LibraryEditions monitored JOIN AlbumEditions edition ON edition.id=monitored.edition_id
      JOIN LibraryAlbums chosen ON chosen.release_group_id=edition.release_group_id JOIN Albums album ON album.id=chosen.release_group_id`).pluck().get(),
  });
  const under = (id: string) => ({ edition: id, file: `${id}=${id}`, waiting: `${id}=${id}`, chosen: `${id} user` });
  try {
    await sync("rg-new");
    assert.deepEqual(albums(), under("rg-old"), "a running download still writes to the old album");
    db.prepare("UPDATE commands SET status='completed' WHERE id=?").run(running);
    await sync("rg-new");
    assert.deepEqual(albums(), under("rg-new"));
  } finally {
    for (const table of ["TrackFiles", "DownloadQueue", "commands", "LibraryEditions", "LibraryAlbums"]) db.prepare(`DELETE FROM ${table}`).run();
  }
});

test("a postponed edition without tracks moves to its new album at the next refresh", async () => {
  resetCatalog(); const { db } = dbModule;
  const [edition] = DOOM_DAYS_PAYLOAD.Releases;
  const empty = { ...edition, Id: "rel-empty", TrackCount: 0, Tracks: [] };
  const sync = async (id: string, Releases: unknown[]) => {
    fetchReturning({ ...DOOM_DAYS_PAYLOAD, id, title: id, Releases });
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup(id, "artist-mbid");
  };
  const album = () => db.prepare("SELECT release_group_mbid FROM AlbumEditions WHERE mbid='rel-empty'").pluck().get();
  await sync("rg-old", [empty]);
  const running = db.prepare("INSERT INTO commands(name,payload,status) VALUES('DownloadAlbum',?,'started')")
    .run(JSON.stringify({ releaseMbid: "rel-empty" })).lastInsertRowid;
  try {
    await sync("rg-new", [edition, empty]);
    assert.equal(album(), "rg-old");
    db.prepare("UPDATE commands SET status='completed' WHERE id=?").run(running);
    await sync("rg-new", [edition, empty]);
    assert.equal(album(), "rg-new");
  } finally {
    db.prepare("DELETE FROM commands").run();
  }
});

test("catalog reconciliation prunes unreferenced removed tracks even without a position collision", async () => {
  resetCatalog(); const { db } = dbModule; const payload = twoTrackPayload(); fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const corrected = { ...payload, Releases: [{ ...payload.Releases[0], TrackCount: 1, Tracks: [payload.Releases[0].Tracks[0]] }] };
  fetchReturning(corrected);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal(db.prepare("SELECT id FROM Tracks WHERE mbid='trk-2'").get(), undefined);
  // A stale completion hash must not hide surplus rows from an interrupted/old writer.
  db.prepare("INSERT INTO Tracks(mbid,release_mbid,recording_mbid,medium_position,position,title) VALUES('surplus','rel-1','rec-2',1,9,'Surplus')").run();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  assert.equal(db.prepare("SELECT id FROM Tracks WHERE mbid='surplus'").get(), undefined);
});

test("an incomplete catalog edition response cannot clear stored track identities", async () => {
  resetCatalog(); const { db } = dbModule; fetchReturning(DOOM_DAYS_PAYLOAD);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const before = db.prepare("SELECT id,mbid,position FROM Tracks").all();
  fetchReturning({ ...DOOM_DAYS_PAYLOAD, Releases: [{ ...DOOM_DAYS_PAYLOAD.Releases[0], Tracks: undefined }] });
  await assert.rejects(servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid"), /complete catalog edition identity and track list/);
  assert.deepEqual(db.prepare("SELECT id,mbid,position FROM Tracks").all(), before);
});

const POMPEII_ALBUM = {
  id: "bad-blood",
  title: "Bad Blood",
  type: "Album",
  secondarytypes: [] as string[],
  images: [] as unknown[],
  artistid: "7808accb-6395-4b25-858c-678bbb73896b",
  artists: [{ id: "7808accb-6395-4b25-858c-678bbb73896b", artistname: "Bastille", sortname: "Bastille" }],
  Releases: [{
    Id: "bad-blood-gb", Title: "Bad Blood", Status: "Official", Country: ["GB"], Label: [], Media: [], TrackCount: 1,
    Tracks: [{ Id: "pompeii-track", ArtistId: "7808accb-6395-4b25-858c-678bbb73896b", RecordingId: "pompeii", TrackName: "Pompeii", TrackNumber: "1", TrackPosition: 1, MediumNumber: 1, DurationMs: 214000 }],
  }],
};

test("an album opened before its artist is in the library credits the artist by name", async () => {
  const { db } = dbModule;
  db.prepare("DELETE FROM ArtistMetadata WHERE mbid = ?").run(POMPEII_ALBUM.artistid);
  globalThis.fetch = (async () => new Response(JSON.stringify(POMPEII_ALBUM))) as typeof fetch;

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("bad-blood", POMPEII_ALBUM.artistid);

  assert.equal(db.prepare("SELECT name FROM ArtistMetadata WHERE mbid = ?").pluck().get(POMPEII_ALBUM.artistid), "Bastille");
  assert.deepEqual(creditedNames(), ["Bastille", "Bastille", "Bastille", "Bastille", "Bastille"]);
});

test("reopening an album stored with an artist code replaces the code in every credit", async () => {
  const { db } = dbModule;
  const code = POMPEII_ALBUM.artistid;
  db.prepare("UPDATE ArtistMetadata SET name = mbid WHERE mbid = ?").run(code);
  storeCodeAsCredit(code);
  globalThis.fetch = (async () => new Response(JSON.stringify(POMPEII_ALBUM))) as typeof fetch;

  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("bad-blood", code);

  assert.deepEqual(creditedNames(), ["Bastille", "Bastille", "Bastille", "Bastille", "Bastille"]);
});

function storeCodeAsCredit(code: string): void {
  for (const table of ["AlbumArtists", "ReleaseGroupArtistCredits", "ReleaseArtistCredits", "RecordingArtistCredits", "TrackArtistCredits"]) {
    dbModule.db.prepare(`UPDATE ${table} SET credited_name = ? WHERE credited_name = 'Bastille'`).run(code);
  }
}

function creditedNames(): unknown[] {
  return dbModule.db.prepare(`
    SELECT credited_name FROM AlbumArtists WHERE release_group_mbid = 'bad-blood'
    UNION ALL SELECT credited_name FROM ReleaseGroupArtistCredits WHERE release_group_id = (SELECT id FROM Albums WHERE mbid = 'bad-blood')
    UNION ALL SELECT credited_name FROM ReleaseArtistCredits WHERE edition_id = (SELECT id FROM AlbumEditions WHERE mbid = 'bad-blood-gb')
    UNION ALL SELECT credited_name FROM RecordingArtistCredits WHERE recording_id = (SELECT id FROM Recordings WHERE mbid = 'pompeii')
    UNION ALL SELECT credited_name FROM TrackArtistCredits WHERE track_id = (SELECT id FROM Tracks WHERE mbid = 'pompeii-track')
  `).pluck().all();
}

test("unchanged tracks and credits avoid servarr:edition-tracks and servarr:release-group-credits write gates when album hash changes", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const { db } = dbModule;
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  db.prepare("INSERT OR REPLACE INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, 'Bastille', 'Bastille')").run(artistMbid);
  const credits = [{ artistId: artistMbid, artistName: "Bastille", artistSortName: "Bastille", creditedName: "Bastille", joinPhrase: "" }];
  const makePayload = (ratingCount: number, tracks: Array<{ Id: string; RecordingId: string; TrackPosition: number; TrackName: string }>) => ({
    id: "lock-rg",
    title: "Lock Album",
    type: "Album",
    secondarytypes: [] as string[],
    rating: { Count: ratingCount, Value: 7 },
    images: [] as unknown[],
    artistid: artistMbid,
    artists: [{ id: artistMbid, artistname: "Bastille", sortname: "Bastille" }],
    ArtistCredits: credits,
    Releases: [{
      Id: "lock-ed-1",
      Title: "Lock Album",
      Status: "Official",
      Country: ["GB"],
      Label: [],
      Media: [],
      ArtistCredits: credits,
      TrackCount: tracks.length,
      Tracks: tracks.map((track) => ({
        ...track,
        ArtistId: artistMbid,
        ArtistCredits: credits,
        RecordingArtistCredits: credits,
        TrackNumber: String(track.TrackPosition),
        MediumNumber: 1,
        DurationMs: 200000,
      })),
    }],
  });
  const baseTracks = [
    { Id: "lock-trk-1", RecordingId: "lock-rec-1", TrackPosition: 1, TrackName: "One" },
    { Id: "lock-trk-2", RecordingId: "lock-rec-2", TrackPosition: 2, TrackName: "Two" },
  ];

  fetchReturning(makePayload(1, baseTracks));
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("lock-rg", artistMbid);

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  fetchReturning(makePayload(2, baseTracks));
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("lock-rg", artistMbid);
  const labels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.equal(labels.filter((label) => label === "servarr:edition-tracks").length, 0, `unexpected edition-tracks lock: ${labels.join(", ")}`);
  assert.equal(labels.filter((label) => label === "servarr:release-group-credits").length, 0, `unexpected release-group-credits lock: ${labels.join(", ")}`);

  // Cross-edition track move still commits atomically without losing either row.
  const swappedPayload = {
    ...makePayload(3, [baseTracks[0]]),
    Releases: [
      {
        ...makePayload(3, [baseTracks[0]]).Releases[0],
        Id: "lock-ed-1",
        Tracks: [{
          ...baseTracks[0],
          ArtistId: artistMbid,
          ArtistCredits: credits,
          RecordingArtistCredits: credits,
          TrackNumber: "1",
          MediumNumber: 1,
          DurationMs: 200000,
        }],
      },
      {
        ...makePayload(3, [baseTracks[1]]).Releases[0],
        Id: "lock-ed-2",
        Title: "Lock Album Bonus",
        Tracks: [{
          ...baseTracks[1],
          TrackPosition: 1,
          ArtistId: artistMbid,
          ArtistCredits: credits,
          RecordingArtistCredits: credits,
          TrackNumber: "1",
          MediumNumber: 1,
          DurationMs: 200000,
        }],
      },
    ],
  };
  fetchReturning(swappedPayload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("lock-rg", artistMbid);
  assert.deepEqual(
    db.prepare("SELECT mbid, release_mbid, position FROM Tracks WHERE mbid IN ('lock-trk-1', 'lock-trk-2') ORDER BY mbid").all(),
    [
      { mbid: "lock-trk-1", release_mbid: "lock-ed-1", position: 1 },
      { mbid: "lock-trk-2", release_mbid: "lock-ed-2", position: 1 },
    ],
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("servarr:artist-albums chunks writes into 25-item batches and skips lock when albums are unchanged", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const makeArtist = (overview: string) => ({
    id: artistMbid,
    artistname: "Bastille",
    sortname: "Bastille",
    overview,
    images: [],
    Albums: Array.from({ length: 60 }, (_, index) => ({
      Id: `artist-chunk-rg-${index}`,
      Title: `Artist Chunk Album ${index}`,
      Type: "Album",
      SecondaryTypes: [],
      ReleaseDate: "2020-01-01",
    })),
  });

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  fetchReturning(makeArtist("Initial bio"));
  await servarrMetadataModule.servarrMetadata.syncArtist(artistMbid);
  const firstLabels = takeSqliteWriteLockLabels();
  assert.ok(
    firstLabels.filter((label) => label === "servarr:artist-albums").length >= 3,
    `expected >= 3 servarr:artist-albums chunks for 60 new albums, got: ${firstLabels.filter((label) => label === "servarr:artist-albums").length}`,
  );

  takeSqliteWriteLockLabels();
  fetchReturning(makeArtist("Updated bio only"));
  await servarrMetadataModule.servarrMetadata.syncArtist(artistMbid);
  const secondLabels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);
  assert.equal(
    secondLabels.filter((label) => label === "servarr:artist-albums").length,
    0,
    `expected zero servarr:artist-albums locks when only artist overview changed, got: ${secondLabels.join(", ")}`,
  );
});

test("deferred edition refresh persists reason/timestamp, exposes it in album page payload, and clears on success", async () => {
  const { MusicBrainzReleaseGroupReadService } = await import("./musicbrainz-release-group-read-service.js");
  const { parseAlbumPageContract } = await import("../../contracts/pages.js");
  const { migrateDeferredEditionRefresh } = await import("../../database/schema/deferred-edition-refresh.js");
  const Database = (await import("better-sqlite3")).default;

  // Additive migration works idempotently on a legacy AlbumEditions table lacking the columns.
  const legacyDb = new Database(":memory:");
  legacyDb.exec("CREATE TABLE AlbumEditions (id INTEGER PRIMARY KEY, mbid TEXT, title TEXT)");
  migrateDeferredEditionRefresh(legacyDb);
  migrateDeferredEditionRefresh(legacyDb);
  const legacyColumns = new Set(
    (legacyDb.prepare("PRAGMA table_info(AlbumEditions)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  assert.ok(legacyColumns.has("refresh_deferred_reason"));
  assert.ok(legacyColumns.has("refresh_deferred_at"));
  legacyDb.close();

  resetCatalog();
  const { db } = dbModule;
  const payload = twoTrackPayload();
  fetchReturning(payload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  addOwnedTrack("trk-1");

  const corrected = {
    ...payload,
    Releases: [{ ...payload.Releases[0], TrackCount: 1, Tracks: [{ ...payload.Releases[0].Tracks[1], TrackPosition: 1 }] }],
  };
  fetchReturning(corrected);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");

  const firstRow = db.prepare("SELECT refresh_deferred_reason, refresh_deferred_at FROM AlbumEditions WHERE mbid = 'rel-1'")
    .get() as { refresh_deferred_reason: string | null; refresh_deferred_at: string | null };
  assert.match(String(firstRow.refresh_deferred_reason ?? ""), /trk-1/);
  assert.ok(firstRow.refresh_deferred_at);

  const page = MusicBrainzReleaseGroupReadService.getPage("rg-skip");
  assert.ok(page);
  const parsed = parseAlbumPageContract(page);
  assert.equal(parsed.deferredRefreshes?.length, 1);
  assert.equal(parsed.deferredRefreshes?.[0].editionMbid, "rel-1");
  assert.match(String(parsed.deferredRefreshes?.[0].reason), /trk-1/);
  assert.equal(parsed.deferredRefreshes?.[0].deferredAt, firstRow.refresh_deferred_at);

  // Repeating while still blocked preserves the original deferred_at timestamp.
  db.prepare("UPDATE AlbumEditions SET refresh_deferred_at = '2026-01-02 03:04:05' WHERE mbid = 'rel-1'").run();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const repeatedRow = db.prepare("SELECT refresh_deferred_at FROM AlbumEditions WHERE mbid = 'rel-1'")
    .get() as { refresh_deferred_at: string | null };
  assert.equal(repeatedRow.refresh_deferred_at, "2026-01-02 03:04:05");

  // Once the holding file is gone, the next refresh commits and clears the notice.
  db.prepare("DELETE FROM TrackFiles WHERE file_path='/library/owned.flac'").run();
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("rg-skip", "artist-mbid");
  const clearedRow = db.prepare("SELECT refresh_deferred_reason, refresh_deferred_at FROM AlbumEditions WHERE mbid = 'rel-1'")
    .get() as { refresh_deferred_reason: string | null; refresh_deferred_at: string | null };
  assert.equal(clearedRow.refresh_deferred_reason, null);
  assert.equal(clearedRow.refresh_deferred_at, null);
  assert.deepEqual(MusicBrainzReleaseGroupReadService.getPage("rg-skip")?.deferredRefreshes, []);
});

test("writeArtistCredits reuses preloaded Tracks and avoids random-UUID mbid IN lookups", async () => {
  const { db } = dbModule;
  const Database = (await import("better-sqlite3")).default;
  const artistMbid = "a1a2a3a4-b1b2-4c3c-8d4d-e1e2e3e4e5e6";
  const credits = [{ artistId: artistMbid, artistName: "Bastille", creditedName: "Bastille", joinPhrase: "" }];
  const payload = (creditName: string) => ({
    id: "credits-plan-rg",
    artistid: artistMbid,
    title: "Credits Plan Album",
    type: "Album",
    secondarytypes: [],
    releasedate: "2020-01-01",
    ArtistCredits: [{ ...credits[0], creditedName: creditName }],
    images: [],
    Releases: [{
      Id: "credits-plan-ed",
      Title: "Credits Plan Album",
      Status: "Official",
      Country: ["GB"],
      ReleaseDate: "2020-01-01",
      TrackCount: 1,
      MediaCount: 1,
      ArtistCredits: [{ ...credits[0], creditedName: creditName }],
      Media: [{ Position: 1, Format: "Digital", Name: "" }],
      Tracks: [{
        Id: "credits-plan-trk",
        RecordingId: "credits-plan-rec",
        ArtistId: artistMbid,
        TrackName: "Track 1",
        TrackNumber: "1",
        TrackPosition: 1,
        MediumNumber: 1,
        DurationMs: 180000,
        ArtistCredits: [{ ...credits[0], creditedName: creditName }],
        RecordingArtistCredits: [{ ...credits[0], creditedName: creditName }],
      }],
    }],
  });

  const captureSql = async (run: () => Promise<void>) => {
    const seen: string[] = [];
    const originalPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (this: typeof db, source: string) {
      seen.push(source.replace(/\s+/g, " ").trim());
      return originalPrepare.call(this, source);
    } as typeof originalPrepare;
    try {
      await run();
    } finally {
      Database.prototype.prepare = originalPrepare;
    }
    return seen;
  };

  fetchReturning(payload("Bastille"));
  const initialSql = await captureSql(() => servarrMetadataModule.servarrMetadata.syncReleaseGroup("credits-plan-rg", artistMbid));
  assert.equal(
    initialSql.some((sql) => /SELECT id, mbid, recording_id FROM Tracks WHERE mbid IN/i.test(sql)),
    false,
    `unexpected Tracks.mbid IN lookup: ${initialSql.join("\n")}`,
  );
  const byEditionSql = initialSql.find((sql) => /SELECT id, mbid, recording_id FROM Tracks WHERE album_edition_id IN/i.test(sql));
  assert.ok(byEditionSql, "expected initial track load for credits to group by album_edition_id");
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${byEditionSql}`).all("[1]") as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
  assert.match(plan, /idx_tracks_edition_recording/);

  // Complete fast-path with updated credits must reuse preloaded Tracks (zero extra Tracks.album_edition_id/mbid lookup).
  fetchReturning(payload("Bastille (Alt)"));
  const fastPathSql = await captureSql(() => servarrMetadataModule.servarrMetadata.syncReleaseGroup("credits-plan-rg", artistMbid));
  assert.equal(
    fastPathSql.some((sql) => /SELECT id, mbid, recording_id FROM Tracks WHERE (mbid|album_edition_id) IN/i.test(sql)),
    false,
    `unexpected extra Tracks lookup on complete fast path: ${fastPathSql.join("\n")}`,
  );
  assert.deepEqual(
    db.prepare(`
      SELECT credited_name FROM TrackArtistCredits
      WHERE track_id = (SELECT id FROM Tracks WHERE mbid = 'credits-plan-trk')
    `).pluck().all(),
    ["Bastille (Alt)"],
  );
});

test("servarr:edition-tracks pre-flushes recordings and chunks clean sibling editions at <= 25 while keeping redirect/swap atomic", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const { db } = dbModule;
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  db.prepare("INSERT OR REPLACE INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, 'Bastille', 'Bastille')").run(artistMbid);

  const makeTrack = (id: string, recordingId: string, position: number, extra: Record<string, unknown> = {}) => ({
    Id: id,
    RecordingId: recordingId,
    ArtistId: artistMbid,
    TrackName: `Track ${id}`,
    TrackNumber: String(position),
    TrackPosition: position,
    MediumNumber: 1,
    DurationMs: 200000,
    ...extra,
  });

  // Initial state: edition 1 has trk-a1 (will redirect) + trk-a2; edition 2 has trk-move (will move to edition 1) + trk-b0.
  const initialPayload = {
    id: "chunk-atomic-rg",
    title: "Box Set",
    type: "Album",
    secondarytypes: [] as string[],
    images: [] as unknown[],
    artistid: artistMbid,
    artists: [{ id: artistMbid, artistname: "Bastille", sortname: "Bastille" }],
    Releases: [
      {
        Id: "chunk-ed-1",
        Title: "Disc 1",
        Status: "Official",
        Country: ["GB"],
        Label: [],
        Media: [{ Position: 1, Format: "CD", Name: "" }],
        TrackCount: 2,
        Tracks: [
          makeTrack("chunk-trk-a1", "chunk-rec-a1-old", 1),
          makeTrack("chunk-trk-a2", "chunk-rec-a2", 2),
        ],
      },
      {
        Id: "chunk-ed-2",
        Title: "Disc 2",
        Status: "Official",
        Country: ["GB"],
        Label: [],
        Media: [{ Position: 1, Format: "CD", Name: "" }],
        TrackCount: 2,
        Tracks: [
          makeTrack("chunk-trk-move", "chunk-rec-move", 1),
          makeTrack("chunk-trk-b0", "chunk-rec-b0", 2),
        ],
      },
    ],
  };

  fetchReturning(initialPayload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("chunk-atomic-rg", artistMbid);

  // Attach video artwork onto chunk-rec-a1-old so redirect atomicity is also verified.
  const oldRec = db.prepare("SELECT id FROM Recordings WHERE mbid = 'chunk-rec-a1-old'").get() as { id: number };
  db.prepare("INSERT INTO ArtworkSources(cover_entity,entity_id,cover_type,source_url) VALUES('Video',?,'cover','https://example.test/chunk-art.jpg')").run(String(oldRec.id));
  db.prepare("INSERT INTO ArtworkLibraryLinks(cover_entity,entity_id,cover_type,file_path,content_hash) VALUES('Video',?,'cover','/library/chunk-art.jpg','hash-chunk')").run(String(oldRec.id));

  // Updated payload:
  // - chunk-ed-1 (atomic): redirects chunk-rec-a1-old -> chunk-rec-a1-new AND receives chunk-trk-move from chunk-ed-2 (connecting both editions into one group!).
  // - chunk-ed-2 (clean sibling): leaves slot 1 empty, keeps chunk-trk-b0 at slot 2, and adds 55 clean tracks at slots 3..57 (55 new recordings + 55 new tracks).
  const cleanSiblingTracks = [
    makeTrack("chunk-trk-b0", "chunk-rec-b0", 2),
    ...Array.from({ length: 55 }, (_, i) => makeTrack(`chunk-trk-b-${i + 1}`, `chunk-rec-b-${i + 1}`, i + 3)),
  ];
  const updatedPayload = {
    ...initialPayload,
    Releases: [
      {
        ...initialPayload.Releases[0],
        TrackCount: 3,
        Tracks: [
          makeTrack("chunk-trk-a1", "chunk-rec-a1-new", 1, { OldRecordingIds: ["chunk-rec-a1-old"] }),
          makeTrack("chunk-trk-a2", "chunk-rec-a2", 2),
          makeTrack("chunk-trk-move", "chunk-rec-move", 3),
        ],
      },
      {
        ...initialPayload.Releases[1],
        TrackCount: cleanSiblingTracks.length,
        Tracks: cleanSiblingTracks,
      },
    ],
  };

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  fetchReturning(updatedPayload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("chunk-atomic-rg", artistMbid);
  const labels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  const editionTrackLocks = labels.filter((label) => label === "servarr:edition-tracks");
  // 56 new recordings (ceil(56/25) = 3 chunks) + 55 clean sibling tracks (ceil(55/25) = 3 chunks) + 1 atomic edition tx = 7 locks.
  assert.ok(
    editionTrackLocks.length >= 7,
    `expected chunked recordings + clean sibling tracks (<= 25 each) + 1 atomic tx (>= 7 locks), got ${editionTrackLocks.length}: ${labels.join(", ")}`,
  );
  assert.equal(db.prepare("SELECT id FROM Recordings WHERE mbid = 'chunk-rec-a1-old'").get(), undefined);
  const newRec = db.prepare("SELECT id FROM Recordings WHERE mbid = 'chunk-rec-a1-new'").get() as { id: number };
  assert.deepEqual(
    db.prepare("SELECT entity_id, source_url FROM ArtworkSources WHERE cover_entity='Video' AND source_url='https://example.test/chunk-art.jpg'").get(),
    { entity_id: String(newRec.id), source_url: "https://example.test/chunk-art.jpg" },
  );
  assert.equal(
    (db.prepare("SELECT release_mbid FROM Tracks WHERE mbid = 'chunk-trk-move'").get() as { release_mbid: string }).release_mbid,
    "chunk-ed-1",
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) FROM Tracks WHERE release_mbid = 'chunk-ed-2'").pluck().get()),
    56,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("servarr:release-group-credits chunks writes at <= 25 and pre-checks onlyFirstArtist outside the write gate", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels, writeLockDiagnostics } = await import("../commands/worker/sqlite-write-lock.js");
  const Database = (await import("better-sqlite3")).default;
  const { db } = dbModule;
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const featArtistMbid = "8909bccd-6395-4b25-858c-678bbb73896c";
  db.prepare("INSERT OR REPLACE INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, 'Bastille', 'Bastille')").run(artistMbid);
  db.prepare("INSERT OR REPLACE INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, 'Guest', 'Guest')").run(featArtistMbid);

  const makePayload = (ratingCount: number, withFullCredits: boolean, trackArtistMbid = artistMbid) => ({
    id: "credits-chunk-rg",
    title: "Credits Chunk Album",
    type: "Album",
    secondarytypes: [] as string[],
    rating: { Count: ratingCount, Value: 8 },
    images: [] as unknown[],
    artistid: artistMbid,
    artists: [
      { id: artistMbid, artistname: "Bastille", sortname: "Bastille" },
      { id: featArtistMbid, artistname: "Guest", sortname: "Guest" },
    ],
    Releases: [{
      Id: "credits-chunk-ed",
      Title: "Credits Chunk Album",
      Status: "Official",
      Country: ["GB"],
      Label: [],
      Media: [{ Position: 1, Format: "Digital", Name: "" }],
      TrackCount: 60,
      Tracks: Array.from({ length: 60 }, (_, index) => ({
        Id: `credits-chunk-trk-${index + 1}`,
        RecordingId: `credits-chunk-rec-${index + 1}`,
        ArtistId: trackArtistMbid,
        ...(withFullCredits
          ? {
              ArtistCredits: [
                { artistId: artistMbid, artistName: "Bastille", creditedName: "Bastille", joinPhrase: " feat. " },
                { artistId: featArtistMbid, artistName: "Guest", creditedName: "Guest", joinPhrase: "" },
              ],
              RecordingArtistCredits: [
                { artistId: artistMbid, artistName: "Bastille", creditedName: "Bastille", joinPhrase: " feat. " },
                { artistId: featArtistMbid, artistName: "Guest", creditedName: "Guest", joinPhrase: "" },
              ],
            }
          : {}),
        TrackName: `Track ${index + 1}`,
        TrackNumber: String(index + 1),
        TrackPosition: index + 1,
        MediumNumber: 1,
        DurationMs: 180000,
      })),
    }],
  });

  // 60 tracks -> 60 TrackArtistCredits + 60 RecordingArtistCredits = 120 creditWrites.
  // At chunk size 25, ceil(120 / 25) = 5 servarr:release-group-credits locks (old chunk size 100 gave only 2).
  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  fetchReturning(makePayload(1, true));
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("credits-chunk-rg", artistMbid);
  const initialLabels = takeSqliteWriteLockLabels();
  const creditLocks = initialLabels.filter((label) => label === "servarr:release-group-credits");
  assert.ok(
    creditLocks.length >= 5,
    `expected >= 5 servarr:release-group-credits chunks for 120 credit writes at <= 25/chunk, got ${creditLocks.length}: ${initialLabels.join(", ")}`,
  );

  // Re-sync with onlyFirstArtist (no ArtistCredits, only ArtistId = artistMbid) and changed rating.
  // Fuller stored credits begin with artistMbid, so pre-check outside the gate must acquire 0 credit locks.
  takeSqliteWriteLockLabels();
  fetchReturning(makePayload(2, false, artistMbid));
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("credits-chunk-rg", artistMbid);
  const onlyFirstLabels = takeSqliteWriteLockLabels();
  assert.equal(
    onlyFirstLabels.filter((label) => label === "servarr:release-group-credits").length,
    0,
    `expected 0 credit locks when onlyFirstArtist matches fuller stored credits, got: ${onlyFirstLabels.join(", ")}`,
  );
  assert.equal(
    Number(db.prepare(`
      SELECT COUNT(*) FROM TrackArtistCredits
      WHERE track_id = (SELECT id FROM Tracks WHERE mbid = 'credits-chunk-trk-1')
    `).pluck().get()),
    2,
    "fuller stored credits must be preserved",
  );

  // Now change ArtistId to featArtistMbid (still onlyFirstArtist=true, but first artist differs).
  // Verify NO selectFirst SELECT executes inside the write gate.
  const selectFirstInsideGate: boolean[] = [];
  const originalPrepare = Database.prototype.prepare;
  Database.prototype.prepare = function (this: typeof db, source: string) {
    const stmt = originalPrepare.call(this, source);
    if (/SELECT artist_id FROM (?:Release|Track|Recording)ArtistCredits WHERE/i.test(source)) {
      const originalGet = stmt.get.bind(stmt);
      stmt.get = (...args: unknown[]) => {
        if (writeLockDiagnostics().held) selectFirstInsideGate.push(true);
        return originalGet.apply(stmt, args as never);
      };
    }
    return stmt;
  } as typeof originalPrepare;
  try {
    takeSqliteWriteLockLabels();
    fetchReturning(makePayload(3, false, featArtistMbid));
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("credits-chunk-rg", artistMbid);
    const changedLabels = takeSqliteWriteLockLabels();
    assert.ok(
      changedLabels.filter((label) => label === "servarr:release-group-credits").length >= 5,
      `expected >= 5 chunked credit locks when first artist changed, got: ${changedLabels.join(", ")}`,
    );
    assert.deepEqual(selectFirstInsideGate, [], "onlyFirstArtist SELECT must not run inside the write gate");
  } finally {
    Database.prototype.prepare = originalPrepare;
    captureSqliteWriteLockLabels(false);
  }
});

test("reconcileReleaseGroupDetail looks up only recordings without a stored track by MBID, once per album, and preserves redirects", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { db } = dbModule;
  const artistMbid = "9809ccde-6395-4b25-858c-678bbb73896d";
  db.prepare("INSERT OR REPLACE INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, 'Bastille', 'Bastille')").run(artistMbid);

  const makeTrack = (id: string, recordingId: string, title: string, pos: number, extra: Record<string, unknown> = {}) => ({
    Id: id,
    RecordingId: recordingId,
    TrackName: title,
    TrackNumber: String(pos),
    TrackPosition: pos,
    MediumNumber: 1,
    DurationMs: 200000,
    ...extra,
  });

  // Seed initial state: 3 unconnected editions sharing recordings in unsorted order.
  const initialPayload = {
    id: "hoist-rec-rg",
    title: "Hoist Recordings Album",
    type: "Album",
    secondarytypes: [] as string[],
    rating: { Count: 1, Value: 7 },
    images: [] as unknown[],
    artistid: artistMbid,
    Releases: [
      {
        Id: "hoist-ed-1",
        Title: "Edition 1",
        Status: "Official",
        Country: ["GB"],
        Media: [{ Position: 1, Format: "Digital", Name: "" }],
        TrackCount: 2,
        Tracks: [
          makeTrack("hoist-trk-1z", "hoist-rec-z", "Old Title Z", 1),
          makeTrack("hoist-trk-1b", "hoist-rec-old-b", "Title A", 2),
        ],
      },
      {
        Id: "hoist-ed-2",
        Title: "Edition 2",
        Status: "Official",
        Country: ["US"],
        Media: [{ Position: 1, Format: "CD", Name: "" }],
        TrackCount: 2,
        Tracks: [
          makeTrack("hoist-trk-2m", "hoist-rec-m", "Title M", 1),
          makeTrack("hoist-trk-2z", "hoist-rec-z", "Old Title Z", 2),
        ],
      },
      {
        Id: "hoist-ed-3",
        Title: "Edition 3",
        Status: "Official",
        Country: ["DE"],
        Media: [{ Position: 1, Format: "Vinyl", Name: "" }],
        TrackCount: 2,
        Tracks: [
          makeTrack("hoist-trk-3z", "hoist-rec-z", "Old Title Z", 1),
          makeTrack("hoist-trk-3m", "hoist-rec-m", "Title M", 2),
        ],
      },
    ],
  };

  fetchReturning(initialPayload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("hoist-rec-rg", artistMbid);

  const oldRecB = db.prepare("SELECT id FROM Recordings WHERE mbid = 'hoist-rec-old-b'").get() as { id: number };
  db.prepare("INSERT INTO ArtworkSources(cover_entity,entity_id,cover_type,source_url) VALUES('Video',?,'cover','https://example.test/hoist-b.jpg')").run(String(oldRecB.id));
  db.prepare("INSERT INTO ArtworkLibraryLinks(cover_entity,entity_id,cover_type,file_path,content_hash) VALUES('Video',?,'cover','/library/hoist-b.jpg','hash-hoist-b')").run(String(oldRecB.id));

  // Cross-edition conflicting redirect must still fail before any write.
  const conflictingPayload = {
    ...initialPayload,
    rating: { Count: 2, Value: 7 },
    Releases: [
      {
        ...initialPayload.Releases[0],
        Tracks: [
          makeTrack("hoist-trk-1z", "hoist-rec-z", "New Title Z", 1, { OldRecordingIds: ["hoist-shared-old"] }),
          makeTrack("hoist-trk-1b", "hoist-rec-a", "Title A", 2),
        ],
      },
      {
        ...initialPayload.Releases[1],
        Tracks: [
          makeTrack("hoist-trk-2m", "hoist-rec-m", "Title M", 1, { OldRecordingIds: ["hoist-shared-old"] }),
          makeTrack("hoist-trk-2z", "hoist-rec-z", "New Title Z", 2),
        ],
      },
      initialPayload.Releases[2],
    ],
  };
  fetchReturning(conflictingPayload);
  await assert.rejects(
    servarrMetadataModule.servarrMetadata.syncReleaseGroup("hoist-rec-rg", artistMbid),
    /Conflicting catalogue OldRecordingIds/,
  );

  // Valid update: 3 unconnected editions with unsorted recording IDs + redirects.
  const updatedPayload = {
    ...initialPayload,
    rating: { Count: 3, Value: 8 },
    Releases: [
      {
        ...initialPayload.Releases[0],
        Tracks: [
          makeTrack("hoist-trk-1z", "hoist-rec-z", "New Title Z", 1),
          makeTrack("hoist-trk-1b", "hoist-rec-a", "Title A", 2, { OldRecordingIds: ["hoist-rec-old-b"] }),
        ],
      },
      {
        ...initialPayload.Releases[1],
        Tracks: [
          makeTrack("hoist-trk-2m", "hoist-rec-m", "Title M", 1),
          makeTrack("hoist-trk-2z", "hoist-rec-z", "New Title Z", 2),
        ],
      },
      {
        ...initialPayload.Releases[2],
        Tracks: [
          makeTrack("hoist-trk-3z", "hoist-rec-z", "New Title Z", 1),
          makeTrack("hoist-trk-3m", "hoist-rec-m", "Title M", 2, { OldRecordingIds: ["hoist-rec-old-y"] }),
        ],
      },
    ],
  };

  const { writeLockDiagnostics } = await import("../commands/worker/sqlite-write-lock.js");
  const recordingLookupArgs: string[][] = [];
  const originalPrepare = Database.prototype.prepare;
  Database.prototype.prepare = function (this: typeof db, source: string) {
    const stmt = originalPrepare.call(this, source);
    if (/FROM\s+Recordings\s+WHERE\s+mbid\s+IN/i.test(source)) {
      const originalAll = stmt.all.bind(stmt);
      stmt.all = (...args: unknown[]) => {
        if (!writeLockDiagnostics().held && typeof args[0] === "string") {
          recordingLookupArgs.push(JSON.parse(args[0]) as string[]);
        }
        return originalAll.apply(stmt, args as never);
      };
    }
    return stmt;
  } as typeof originalPrepare;

  try {
    fetchReturning(updatedPayload);
    await servarrMetadataModule.servarrMetadata.syncReleaseGroup("hoist-rec-rg", artistMbid);
  } finally {
    Database.prototype.prepare = originalPrepare;
  }

  assert.equal(
    recordingLookupArgs.length,
    1,
    `expected 1 combined Recordings lookup per release group, got ${recordingLookupArgs.length}: ${JSON.stringify(recordingLookupArgs)}`,
  );
  assert.deepEqual(
    recordingLookupArgs[0],
    ["hoist-rec-a"],
    "a merged id that no track here has is not worth a disk seek",
  );
  assert.equal(db.prepare("SELECT id FROM Recordings WHERE mbid = 'hoist-rec-old-b'").get(), undefined);
  const newRecA = db.prepare("SELECT id FROM Recordings WHERE mbid = 'hoist-rec-a'").get() as { id: number };
  assert.deepEqual(
    db.prepare("SELECT entity_id, source_url FROM ArtworkSources WHERE cover_entity='Video' AND source_url='https://example.test/hoist-b.jpg'").get(),
    { entity_id: String(newRecA.id), source_url: "https://example.test/hoist-b.jpg" },
  );
  assert.equal(
    (db.prepare("SELECT title FROM Recordings WHERE mbid = 'hoist-rec-z'").get() as { title: string }).title,
    "New Title Z",
  );
  assert.equal(
    (db.prepare("SELECT title FROM Recordings WHERE mbid = 'hoist-rec-m'").get() as { title: string }).title,
    "Title M",
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("servarr:release-group-header skips unchanged AlbumEditions while updating changed and new editions", async () => {
  const { writeLockDiagnostics } = await import("../commands/worker/sqlite-write-lock.js");
  const Database = (await import("better-sqlite3")).default;
  const { db } = dbModule;
  const artistMbid = "a809ddef-6395-4b25-858c-678bbb73896e";
  db.prepare("INSERT OR REPLACE INTO ArtistMetadata (mbid, name, sort_name) VALUES (?, 'Bastille', 'Bastille')").run(artistMbid);

  const initialPayload = {
    id: "prediff-ed-rg",
    title: "Pre-diff Editions Album",
    type: "Album",
    secondarytypes: [] as string[],
    images: [] as unknown[],
    artistid: artistMbid,
    Releases: [
      {
        Id: "prediff-ed-unchanged",
        Title: "Unchanged Edition",
        Status: "Official",
        Country: ["GB"],
        ReleaseDate: "2020-01-01",
        Barcode: "111111111111",
        CatalogNumbers: ["CAT-1"],
        Asin: "B0001",
        Script: "Latn",
        Language: "eng",
        Media: [{ Position: 1, Format: "Digital", Name: "" }],
        TrackCount: 0,
        Tracks: [],
      },
      {
        Id: "prediff-ed-changed",
        Title: "Changed Edition",
        Status: "Official",
        Country: ["US"],
        ReleaseDate: "2020-01-02",
        Barcode: "222222222222",
        CatalogNumbers: ["CAT-2"],
        Asin: "B0002",
        Script: "Latn",
        Language: "eng",
        Media: [{ Position: 1, Format: "CD", Name: "" }],
        TrackCount: 0,
        Tracks: [],
      },
    ],
  };

  fetchReturning(initialPayload);
  await servarrMetadataModule.servarrMetadata.syncReleaseGroup("prediff-ed-rg", artistMbid);

  const runWithEditionSpy = async (payload: unknown) => {
    const writtenEditionMbids: string[] = [];
    const editionSelectInsideGate: boolean[] = [];
    const originalPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (this: typeof db, source: string) {
      const stmt = originalPrepare.call(this, source);
      if (/INSERT\s+INTO\s+AlbumEditions/i.test(source)) {
        const originalRun = stmt.run.bind(stmt);
        stmt.run = (...args: unknown[]) => {
          if (writeLockDiagnostics().held) {
            writtenEditionMbids.push(String(args[0]));
          }
          return originalRun.apply(stmt, args as never);
        };
      } else if (/FROM\s+AlbumEditions\s+WHERE\s+mbid\s+IN/i.test(source)) {
        const originalAll = stmt.all.bind(stmt);
        stmt.all = (...args: unknown[]) => {
          if (writeLockDiagnostics().held) {
            editionSelectInsideGate.push(true);
          }
          return originalAll.apply(stmt, args as never);
        };
      }
      return stmt;
    } as typeof originalPrepare;

    try {
      fetchReturning(payload);
      await servarrMetadataModule.servarrMetadata.syncReleaseGroup("prediff-ed-rg", artistMbid);
    } finally {
      Database.prototype.prepare = originalPrepare;
    }
    return { writtenEditionMbids, editionSelectInsideGate };
  };

  // Update 1:
  // - prediff-ed-unchanged: omits barcode + carried fields (must keep stored values AND be skipped inside write gate!)
  // - prediff-ed-changed: explicitly clears carried fields to null via []/null and updates barcode
  // - prediff-ed-new: newly added edition
  const { Barcode: _b, CatalogNumbers: _c, Asin: _a, Script: _s, Language: _l, ...unchangedWithoutOptional } = initialPayload.Releases[0];
  const update1 = await runWithEditionSpy({
    ...initialPayload,
    title: "Pre-diff Editions Album (v2)",
    Releases: [
      unchangedWithoutOptional,
      {
        ...initialPayload.Releases[1],
        Barcode: "999999999999",
        CatalogNumbers: [],
        Asin: null,
        Script: null,
        Language: null,
      },
      {
        Id: "prediff-ed-new",
        Title: "New Edition",
        Status: "Official",
        Country: ["JP"],
        ReleaseDate: "2020-02-01",
        Barcode: "333333333333",
        CatalogNumbers: ["CAT-3"],
        Asin: "B0003",
        Script: "Jpan",
        Language: "jpn",
        Media: [{ Position: 1, Format: "CD", Name: "" }],
        TrackCount: 0,
        Tracks: [],
      },
    ],
  });

  assert.deepEqual(update1.editionSelectInsideGate, [], "AlbumEditions pre-diff SELECT must run outside the write gate");
  assert.deepEqual(
    update1.writtenEditionMbids,
    ["prediff-ed-changed", "prediff-ed-new"],
    `expected only changed and new editions written inside write gate, got: ${JSON.stringify(update1.writtenEditionMbids)}`,
  );

  const readEdition = (mbid: string) => db.prepare(`
    SELECT barcode, catalog_numbers, asin, script, language
    FROM AlbumEditions WHERE mbid = ?
  `).get(mbid) as { barcode: string | null; catalog_numbers: string | null; asin: string | null; script: string | null; language: string | null };

  assert.deepEqual(readEdition("prediff-ed-unchanged"), {
    barcode: "111111111111",
    catalog_numbers: JSON.stringify(["CAT-1"]),
    asin: "B0001",
    script: "Latn",
    language: "eng",
  });
  assert.deepEqual(readEdition("prediff-ed-changed"), {
    barcode: "999999999999",
    catalog_numbers: null,
    asin: null,
    script: null,
    language: null,
  });
  assert.deepEqual(readEdition("prediff-ed-new"), {
    barcode: "333333333333",
    catalog_numbers: JSON.stringify(["CAT-3"]),
    asin: "B0003",
    script: "Jpan",
    language: "jpn",
  });

  // Update 2: repeat cleared fields ([]/null against stored NULL) and unchanged editions.
  // Zero AlbumEditions writes should run inside the write gate.
  const update2 = await runWithEditionSpy({
    ...initialPayload,
    title: "Pre-diff Editions Album (v3)",
    Releases: [
      unchangedWithoutOptional,
      {
        ...initialPayload.Releases[1],
        Barcode: "999999999999",
        CatalogNumbers: [],
        Asin: null,
        Script: null,
        Language: null,
      },
      {
        Id: "prediff-ed-new",
        Title: "New Edition",
        Status: "Official",
        Country: ["JP"],
        ReleaseDate: "2020-02-01",
        Barcode: "333333333333",
        CatalogNumbers: ["CAT-3"],
        Asin: "B0003",
        Script: "Jpan",
        Language: "jpn",
        Media: [{ Position: 1, Format: "CD", Name: "" }],
        TrackCount: 0,
        Tracks: [],
      },
    ],
  });
  assert.deepEqual(update2.editionSelectInsideGate, []);
  assert.deepEqual(update2.writtenEditionMbids, []);
});
