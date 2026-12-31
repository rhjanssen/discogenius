import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("album-disabled-library");

let dbModule: typeof import("../../database.js");
let albumRouter: typeof import("./album.js").default;

before(async () => {
  ({ dbModule } = await openActiveSchemaDb());
  albumRouter = (await import("./album.js")).default;
});

after(() => closeActiveSchemaDb(dbModule, tempDir));

function getHandler(method: "get", pathName: string): (req: any, res: any) => Promise<void> {
  const layer = (albumRouter as any).stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} ${pathName}`);
  return layer.route.stack[0].handle;
}

async function call(method: "get", pathName: string, req: any) {
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  await getHandler(method, pathName)(req, res);
  return res;
}

test("a user unmonitor reads as unmonitored even when a disabled library still holds the album", async () => {
  const { db } = dbModule;
  const artistMbid = "00000001-0000-4000-8000-0000000d1sa1";
  const releaseGroupMbid = "00000002-0000-4000-8000-0000000d1sa1";
  const releaseMbid = "00000003-0000-4000-8000-0000000d1sa1";

  const artistId = (db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Bastille') RETURNING id")
    .get(artistMbid) as { id: number }).id;
  const albumId = (db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type, first_release_date)
    VALUES (?, ?, ?, 'Bad Blood', 'Album', '2013-03-04')
    RETURNING id
  `).get(releaseGroupMbid, artistMbid, artistId) as { id: number }).id;
  const editionId = (db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id,
      title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, 'Bad Blood', 'Official', '2013-03-04', 1, 0)
    RETURNING id
  `).get(releaseMbid, releaseGroupMbid, albumId, artistMbid, artistId) as { id: number }).id;

  const libraries = db.prepare("SELECT id, name FROM Libraries WHERE name IN ('Stereo', 'Spatial')")
    .all() as Array<{ id: number; name: string }>;
  const stereoId = libraries.find((library) => library.name === "Stereo")!.id;
  const spatialId = libraries.find((library) => library.name === "Spatial")!.id;
  db.prepare("UPDATE Libraries SET enabled = CASE WHEN id = ? THEN 0 ELSE 1 END WHERE id IN (?, ?)")
    .run(spatialId, stereoId, spatialId);
  for (const libraryId of [stereoId, spatialId]) {
    db.prepare(`
      INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, reason, curation_version)
      VALUES (?, ?, 'auto', 0, 'test', 1)
    `).run(libraryId, albumId);
    db.prepare(`
      INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
      VALUES (?, ?, 'auto', 'test', 1)
    `).run(libraryId, editionId);
  }

  const before = await call("get", "/:albumId/page", { params: { albumId: releaseGroupMbid } });
  assert.equal(before.statusCode, 200);
  assert.equal(before.body.album.is_monitored, true);

  const { AlbumCommandService } = await import("../../services/music/album-command-service.js");
  const unmonitor = await AlbumCommandService.updateAlbum(releaseGroupMbid, false, undefined, { kind: "all-audio-libraries" });
  assert.equal(unmonitor.success, true, JSON.stringify(unmonitor));
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM LibraryAlbums WHERE library_id = ?").get(spatialId) as { count: number }).count,
    1,
    "the disabled library's row stays in place",
  );

  const page = await call("get", "/:albumId/page", { params: { albumId: releaseGroupMbid } });
  assert.equal(page.statusCode, 200);
  assert.equal(page.body.album.is_monitored, false);
  assert.equal(page.body.album.decision_label, "Unmonitored by you");
});
