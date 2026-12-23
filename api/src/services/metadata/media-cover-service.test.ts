import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import * as jpeg from "jpeg-js";
import { execFileSync } from "node:child_process";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-media-cover-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let mediaCoverServiceModule: typeof import("./media-cover-service.js");
let mediaCoverImageModule: typeof import("./media-cover-image.js");
let materializationModule: typeof import("./media-cover-materialization.js");
let configModule: typeof import("../config/config.js");
const originalFetch = globalThis.fetch;

test("legacy PNG masters convert locally into correctly named JPEG sidecars without repeated writes", async () => {
  const { PNG } = await import("pngjs");
  const entityId = "legacy-png-to-jpeg", sourceUrl = "https://example.com/legacy.png";
  const png = new PNG({ width: 700, height: 600 });png.data.fill(255);
  const bytes = PNG.sync.write(png);
  globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/png" } });
  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity: "Album", coverType: "cover", sourceUrl });
    // A pre-redesign original may still exist until witnessed migration.
    fs.writeFileSync(path.join(tempDir,"media-cover","Albums",entityId,"cover.png"),bytes);
    globalThis.fetch = async () => { throw new Error("Local conversion must not fetch"); };
    const outputPath = path.join(tempDir, entityId, "cover.jpg");
    assert.equal(mediaCoverServiceModule.syncCachedMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "missing");
    assert.equal(fs.existsSync(outputPath), false);
    assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "written");
    const decoded = jpeg.decode(fs.readFileSync(outputPath));assert.equal(decoded.width,700);assert.equal(decoded.height,600);
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(entityId,"Album"),outputPath);
    const before = dbModule.db.prepare("SELECT total_changes() AS count").get();
    assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "unchanged");
    assert.deepEqual(dbModule.db.prepare("SELECT total_changes() AS count").get(),before);
  } finally { globalThis.fetch = originalFetch; }
});

test("real WebP and GIF artwork materializes full-size JPEGs from local and remote selected origins", async () => {
  const { resolveFfmpegBinary } = await import("../mediafiles/audioUtils.js");
  const { PNG } = await import("pngjs");
  const fixture = path.join(tempDir,"native-codec-fixture.png"),png = new PNG({width:720,height:640});png.data.fill(255);
  fs.writeFileSync(fixture,PNG.sync.write(png));
  try {
    for (const extension of ["webp","gif"]) {
      const native=path.join(tempDir,`native-codec-fixture.${extension}`);
      execFileSync(resolveFfmpegBinary(),["-v","error","-i",fixture,"-frames:v","1","-threads","1",native],{windowsHide:true,timeout:30_000});
      const bytes=fs.readFileSync(native),entityId=`native-${extension}`,sourceUrl=`https://example.com/master.${extension}`;
      globalThis.fetch = async () => new Response(bytes,{headers:{"content-type":`image/${extension}`}});
      await mediaCoverServiceModule.ensureCachedMediaCover({entityId,coverEntity:"Album",coverType:"cover",sourceUrl});
      assert.deepEqual(fs.readdirSync(path.join(tempDir,"media-cover","Albums",entityId)).sort(),["cover-250.jpg","cover-500.jpg"]);
      if (extension === "webp") {
        fs.writeFileSync(path.join(tempDir,"media-cover","Albums",entityId,"cover.webp"),bytes);
        globalThis.fetch=async()=>{throw new Error("Legacy WebP conversion must not fetch");};
      }
      const outputPath=path.join(tempDir,entityId,"cover.jpg");
      assert.equal(await materializationModule.materializeMediaCoverToFile({entityId,coverEntity:"Album",outputPath}),"written");
      const decoded=jpeg.decode(fs.readFileSync(outputPath));assert.equal(decoded.width,720);assert.equal(decoded.height,640);
      globalThis.fetch=async()=>{throw new Error("Repeat must not fetch");};
      const before=dbModule.db.prepare("SELECT total_changes() AS count").get();
      assert.equal(await materializationModule.materializeMediaCoverToFile({entityId,coverEntity:"Album",outputPath}),"unchanged");
      assert.deepEqual(dbModule.db.prepare("SELECT total_changes() AS count").get(),before);
    }
    const {decodeArtworkImage}=await import("./media-cover-image.js");
    await assert.rejects(decodeArtworkImage(Buffer.from("not webp"),".webp"),/do not match/);
    await assert.rejects(decodeArtworkImage(Buffer.alloc(33*1024*1024),".gif"),/32 MiB/);
  } finally { globalThis.fetch=originalFetch; }
});

test("import materializes a selected original without recreating a cache master and repeats without writes", async () => {
  const entityId = "import-selected-original", url = "https://example.com/import-master.jpg";
  const bytes = Buffer.from(jpeg.encode({ width: 1200, height: 900, data: Buffer.alloc(1200 * 900 * 4, 150) }, 95).data);
  const folder = path.join(tempDir, "media-cover", "Albums", entityId);
  const outputPath = path.join(tempDir, "import-library", "cover.jpg");
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(bytes, { headers: { "content-type": "image/jpeg" } }); };
  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity: "Album", coverType: "cover", sourceUrl: url });
    assert.equal(fs.existsSync(path.join(folder, "cover.jpg")), false);
    assert.equal(mediaCoverServiceModule.syncCachedMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "missing",
      "Local-only retag/scan cannot promote a display proxy or fetch an original");
    assert.equal(requests, 1);
    assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "written");
    assert.deepEqual(fs.readFileSync(outputPath), bytes);
    assert.deepEqual(fs.readdirSync(folder).sort(), ["cover-250.jpg", "cover-500.jpg"]);
    const before = dbModule.db.prepare("SELECT total_changes() AS count").get() as { count: number };
    assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "unchanged");
    assert.deepEqual(dbModule.db.prepare("SELECT total_changes() AS count").get(), before);
    assert.equal(requests, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("proxy cache validates bytes, skips intact refreshes and repairs missing or damaged derivatives", async () => {
  const entityId = "proxy-integrity", sourceUrl = "https://example.com/proxy-integrity.jpg";
  const bytes = Buffer.from(jpeg.encode({ width: 600, height: 600, data: Buffer.alloc(600 * 600 * 4, 120) }, 95).data);
  const options = { entityId, sourceUrl, coverEntity: "Album" as const, coverType: "cover" };
  const folder = path.join(tempDir, "media-cover", "Albums", entityId);
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(bytes, { headers: { "content-type": "image/jpeg" } }); };
  try {
    await Promise.all([
      mediaCoverServiceModule.ensureCachedMediaCover(options),
      mediaCoverServiceModule.ensureCachedMediaCover(options),
    ]);
    const changes = dbModule.db.prepare("SELECT total_changes() AS count").get();
    await mediaCoverServiceModule.ensureCachedMediaCover(options);
    assert.equal(requests, 1);
    assert.deepEqual(dbModule.db.prepare("SELECT total_changes() AS count").get(), changes);
    const current = () => mediaCoverServiceModule.isMediaCoverSourceCacheCurrent(entityId, "Album", "cover", sourceUrl);
    assert.equal(current(), true);
    const proxy = path.join(folder, "cover-250.jpg");
    const valid = fs.readFileSync(proxy);
    const damaged = Buffer.from(valid); damaged[damaged.length - 1] ^= 1;
    fs.writeFileSync(proxy, damaged);
    assert.equal(current(), false, "Same-size corruption must invalidate a proxy");
    await mediaCoverServiceModule.ensureCachedMediaCover(options);
    assert.deepEqual(fs.readFileSync(proxy), valid);
    fs.unlinkSync(path.join(folder, "cover-500.jpg"));
    assert.equal(current(), false);
    await mediaCoverServiceModule.ensureCachedMediaCover(options);
    assert.equal(current(), true);
    assert.equal(requests, 3);
    assert.deepEqual(fs.readdirSync(folder).sort(), ["cover-250.jpg", "cover-500.jpg"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("late artwork fetch cannot overwrite a newer selected source or its proxies", async () => {
  const entityId = "proxy-source-race", coverEntity = "Album" as const, coverType = "cover";
  const bytes = Buffer.from(jpeg.encode({ width: 600, height: 600, data: Buffer.alloc(600 * 600 * 4, 140) }, 95).data);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  globalThis.fetch = async input => {
    if (String(input).endsWith("old.jpg")) { started(); await held; }
    return new Response(bytes, { headers: { "content-type": "image/jpeg" } });
  };
  try {
    const old = mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity, coverType, sourceUrl: "https://example.com/old.jpg" });
    await pending;
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity, coverType, sourceUrl: "https://example.com/new.jpg" });
    const changes = dbModule.db.prepare("SELECT total_changes() AS count").get();
    release();
    assert.equal(await old, null);
    assert.equal(mediaCoverServiceModule.getSelectedArtworkSource(entityId, coverEntity, coverType)?.url, "https://example.com/new.jpg");
    assert.deepEqual(dbModule.db.prepare("SELECT total_changes() AS count").get(), changes);
    assert.deepEqual(fs.readdirSync(path.join(tempDir, "media-cover", "Albums", entityId)).sort(), ["cover-250.jpg", "cover-500.jpg"]);
  } finally { release(); globalThis.fetch = originalFetch; }
});

test("failed proxy database publication preserves prior source and files", async () => {
  const entityId = "proxy-publication-failure", coverEntity = "Album" as const, coverType = "cover";
  const bytes = Buffer.from(jpeg.encode({ width: 600, height: 600, data: Buffer.alloc(600 * 600 * 4, 160) }, 95).data);
  globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/jpeg" } });
  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity, coverType, sourceUrl: "https://example.com/previous.jpg" });
    const folder = path.join(tempDir, "media-cover", "Albums", entityId);
    const previous = fs.readFileSync(path.join(folder, "cover-500.jpg"));
    const source = mediaCoverServiceModule.getSelectedArtworkSource(entityId, coverEntity, coverType);
    dbModule.db.exec("CREATE TRIGGER reject_proxy BEFORE INSERT ON ArtworkProxyVariants BEGIN SELECT RAISE(ABORT, 'fixture proxy failure'); END");
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity, coverType, sourceUrl: "https://example.com/replacement.jpg" });
    assert.deepEqual(mediaCoverServiceModule.getSelectedArtworkSource(entityId, coverEntity, coverType), source);
    assert.deepEqual(fs.readFileSync(path.join(folder, "cover-500.jpg")), previous);
    assert.deepEqual(fs.readdirSync(folder).sort(), ["cover-250.jpg", "cover-500.jpg"]);
  } finally { dbModule.db.exec("DROP TRIGGER IF EXISTS reject_proxy"); globalThis.fetch = originalFetch; }
});

test("import artwork converts PNG into a full-resolution JPEG rather than renaming its bytes", async () => {
  const { PNG } = await import("pngjs");
  const entityId = "import-png-original", url = "https://example.com/master.png";
  const png = new PNG({ width: 800, height: 700 });
  png.data.fill(255);
  const bytes = PNG.sync.write(png);
  const folder = path.join(tempDir, "media-cover", "Albums", entityId);
  const outputPath = path.join(tempDir, "png-library", "cover.jpg");
  globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/png" } });
  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity: "Album", coverType: "cover", sourceUrl: url });
    assert.equal(fs.existsSync(path.join(folder, "cover.png")), false);
    assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), "written");
    const image = jpeg.decode(fs.readFileSync(outputPath));
    assert.equal(image.width, 800);
    assert.equal(image.height, 700);
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(entityId, "Album"), outputPath);
  } finally { globalThis.fetch = originalFetch; }
});

test("failed or superseded artwork materialization preserves the previous sidecar and cleans staging files", async () => {
  const entityId = "import-artwork-failure", url = "https://example.com/selected.jpg";
  const bytes = Buffer.from(jpeg.encode({ width: 600, height: 600, data: Buffer.alloc(600 * 600 * 4, 100) }, 95).data);
  const folder = path.join(tempDir, "media-cover", "Albums", entityId);
  const outputDir = path.join(tempDir, "failure-library"), outputPath = path.join(outputDir, "cover.jpg");
  fs.mkdirSync(outputDir);
  fs.writeFileSync(outputPath, "previous cover bytes");
  globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/jpeg" } });
  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, coverEntity: "Album", coverType: "cover", sourceUrl: url });
    assert.equal(fs.existsSync(path.join(folder, "cover.jpg")), false);
    dbModule.db.exec("CREATE TRIGGER reject_artwork_link BEFORE INSERT ON ArtworkLibraryLinks BEGIN SELECT RAISE(ABORT, 'fixture artwork link failure'); END");
    await assert.rejects(materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), /fixture artwork link failure/);
    assert.equal(fs.readFileSync(outputPath, "utf8"), "previous cover bytes");
    dbModule.db.exec("DROP TRIGGER reject_artwork_link");
    globalThis.fetch = async () => {
      dbModule.db.prepare("UPDATE ArtworkSources SET source_url = ? WHERE entity_id = ?").run("https://example.com/new-selection.jpg", entityId);
      return new Response(bytes, { headers: { "content-type": "image/jpeg" } });
    };
    await assert.rejects(materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), /source changed during materialization/);
    assert.equal(fs.readFileSync(outputPath, "utf8"), "previous cover bytes");
    assert.deepEqual(fs.readdirSync(outputDir), ["cover.jpg"]);
    globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/jpeg", "content-length": String(33 * 1024 * 1024) } });
    await assert.rejects(materializationModule.materializeMediaCoverToFile({ entityId, coverEntity: "Album", outputPath }), /Could not fetch selected Album artwork/);
    assert.equal(fs.readFileSync(outputPath, "utf8"), "previous cover bytes");
  } finally {
    dbModule.db.exec("DROP TRIGGER IF EXISTS reject_artwork_link");
    globalThis.fetch = originalFetch;
  }
});

test("artist and video masters retain exact row links after relocation and cache loss", async () => {
  const bytes = Buffer.from(jpeg.encode({ width: 600, height: 600, data: Buffer.alloc(600 * 600 * 4, 120) }, 95).data);
  globalThis.fetch = async () => new Response(bytes, { headers: { "content-type": "image/jpeg" } });
  try {
    for (const scope of [{ coverEntity: "Artist" as const, coverType: "poster", fileType: "cover" },
      { coverEntity: "Video" as const, coverType: "cover", fileType: "video_thumbnail" }]) {
      const recordingMbid = "linked-video-recording";
      const entityId = scope.coverEntity === "Video"
        ? String(dbModule.db.prepare("INSERT INTO Recordings (mbid,title,is_video) VALUES (?, 'Video artwork fixture',1)").run(recordingMbid).lastInsertRowid)
        : `linked-${scope.coverEntity}`;
      const sourceUrl = `https://example.com/${scope.coverEntity}.jpg`;
      const outputPath = path.join(tempDir, entityId, "sidecar.jpg"), renamedPath = path.join(tempDir, entityId, "renamed.jpg");
      await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, ...scope, sourceUrl });
      assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId, ...scope, outputPath }), "written");
      const id = Number(dbModule.db.prepare(`INSERT INTO MetadataFiles
        (artist_id,relative_path,file_path,library_root,extension,type,file_type,canonical_artist_mbid,canonical_recording_mbid)
        VALUES ('test-artist',?,?,?,'jpg',?,?,?,?)`)
        .run("sidecar.jpg", outputPath, tempDir, scope.coverEntity === "Artist" ? "ArtistImage" : "TrackImage", scope.fileType,
          scope.coverEntity === "Artist" ? entityId : null, scope.coverEntity === "Video" ? recordingMbid : null).lastInsertRowid);
      mediaCoverServiceModule.linkCachedMediaCoverSidecar({ entityId, ...scope, coverTypes: [scope.coverType], outputPath, metadataFileId: id });
      fs.renameSync(outputPath, renamedPath);
      dbModule.db.prepare("UPDATE MetadataFiles SET file_path = ? WHERE id = ?").run(renamedPath, id);
      const cache = path.join(tempDir, "media-cover", ...(scope.coverEntity === "Video" ? ["Videos"] : []), entityId);
      fs.rmSync(cache, { recursive: true });
      assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(entityId, scope.coverEntity, scope.coverType), renamedPath);
      await mediaCoverServiceModule.ensureCachedMediaCover({ entityId, ...scope, sourceUrl });
      assert.equal(fs.existsSync(path.join(cache, `${scope.coverType}.jpg`)), false);
      assert.deepEqual(fs.readFileSync(renamedPath), bytes);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("library artwork moves the original into its sidecar and refetches when switching sources", async () => {
  const root = path.join(tempDir, "master-library");
  fs.mkdirSync(root, { recursive: true });
  const mbid = "library-master-album";
  const sourceA = "https://example.com/provider-original.jpg";
  const sourceB = "https://example.com/canonical-original.jpg";
  const masterA = Buffer.from(jpeg.encode({ width: 1500, height: 1500, data: Buffer.alloc(1500 * 1500 * 4, 200) }, 95).data);
  const masterB = Buffer.from(jpeg.encode({ width: 1500, height: 1500, data: Buffer.alloc(1500 * 1500 * 4, 100) }, 95).data);
  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    fetchCount++;
    return new Response(String(url) === sourceA ? masterA : masterB, { headers: { "content-type": "image/jpeg" } });
  };
  try {
    const cache = path.join(tempDir, "media-cover", "Albums", mbid);
    const outputPath = path.join(root, "Artist", "Album", "cover.jpg");
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId: mbid, coverEntity: "Album", coverType: "cover", sourceUrl: sourceA });
    assert.equal(await materializationModule.materializeMediaCoverToFile({ entityId: mbid, coverEntity: "Album", libraryRoot: root, outputPath }), "written");
    assert.deepEqual(fs.readFileSync(outputPath), masterA);
    assert.equal(fs.existsSync(path.join(cache, "cover.jpg")), false);
    assert.equal(jpeg.decode(fs.readFileSync(path.join(cache, "cover-500.jpg"))).height, 500);
    assert.equal(jpeg.decode(fs.readFileSync(path.join(cache, "cover-250.jpg"))).height, 250);
    const storedA = mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album")!;
    assert.equal(jpeg.decode(fs.readFileSync(storedA)).height, 1500);
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId: mbid, coverEntity: "Album", coverType: "cover", sourceUrl: sourceB });
    await materializationModule.materializeMediaCoverToFile({ entityId: mbid, coverEntity: "Album", libraryRoot: root, outputPath });
    assert.deepEqual(fs.readFileSync(outputPath), masterB);
    assert.equal(storedA, outputPath, "The sidecar itself is the master, with no archive duplicate");
    assert.equal(fs.existsSync(path.join(root, ".discogenius")), false);
    assert.deepEqual(fs.readdirSync(path.dirname(outputPath)), ["cover.jpg"]);
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId: mbid, coverEntity: "Album", coverType: "cover", sourceUrl: sourceA });
    await materializationModule.materializeMediaCoverToFile({ entityId: mbid, coverEntity: "Album", libraryRoot: root, outputPath });
    assert.deepEqual(fs.readFileSync(outputPath), masterA);
    assert.equal(fetchCount, 6);
    assert.equal(fs.existsSync(path.join(cache, "cover.jpg")), false);
    const metadataId = Number(dbModule.db.prepare(`INSERT INTO MetadataFiles
      (artist_id, type, relative_path, file_path, library_root, extension, file_type,canonical_release_group_mbid)
      VALUES ('test-artist', 'album_cover', ?, ?, ?, 'jpg', 'cover',?)`)
      .run(path.relative(root, outputPath), outputPath, root,mbid).lastInsertRowid);
    mediaCoverServiceModule.linkCachedMediaCoverSidecar({ entityId: mbid, coverEntity: "Album", outputPath, metadataFileId: metadataId });
    const renamedDir = path.join(root, "Artist", "Renamed Album");
    fs.renameSync(path.dirname(outputPath), renamedDir);
    const renamedPath = path.join(renamedDir, "cover.jpg");
    dbModule.db.prepare("UPDATE MetadataFiles SET file_path = ?, relative_path = ? WHERE id = ?")
      .run(renamedPath, path.relative(root, renamedPath), metadataId);
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album"), renamedPath);
    assert.deepEqual(fs.readFileSync(renamedPath), masterA);
    fs.rmSync(cache, { recursive: true });
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album"), renamedPath,
      "Cache removal preserves the exact tracked library master");
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverSourceUrlFromLocalUrl(`/media-cover/Albums/${mbid}/cover.jpg`), sourceA);
    await mediaCoverServiceModule.ensureCachedMediaCover({ entityId: mbid, coverEntity: "Album", coverType: "cover", sourceUrl: sourceA });
    assert.equal(fetchCount, 6, "Refresh and import fetch independently; rebuild uses verified library bytes while offline");
    assert.deepEqual(fs.readdirSync(cache).sort(), ["cover-250.jpg", "cover-500.jpg"]);
    assert.deepEqual(fs.readFileSync(renamedPath), masterA);
    assert.equal(mediaCoverServiceModule.isMediaCoverRevisionCacheCurrent(mbid, "Album", "cover", sourceRevision(sourceA)), true);
    fs.writeFileSync(renamedPath, masterB);
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album"), null,
      "A different edition's sidecar cannot masquerade as this selected original");
    fs.writeFileSync(renamedPath, masterA);
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album"), renamedPath);
    dbModule.db.prepare("DELETE FROM MetadataFiles WHERE id = ?").run(metadataId);
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album"), null,
      "Removing its tracked row cannot leave a path-only link to the physical image");
    assert.equal(mediaCoverServiceModule.getCachedMediaCoverSourceUrlFromLocalUrl(`/media-cover/AlbumEditions/${mbid}/cover.jpg`), null,
      "An edition cannot inherit the source of an album with the same URL identifier");
  } finally { globalThis.fetch = originalFetch; }
});

function sourceRevision(url: string): string {
  return crypto.createHash("sha256").update(url).digest("hex").slice(0, 16);
}

function linkProviderArtworkCandidate(options: {
  releaseGroupMbid: string;
  provider: string;
  providerId: string;
  libraryClass?: "stereo" | "spatial";
}): void {
  const { db } = dbModule;
  const releaseGroup = db.prepare(`
    SELECT id, artist_metadata_id, artist_mbid, title
    FROM Albums
    WHERE mbid = ?
  `).get(options.releaseGroupMbid) as {
    id: number;
    artist_metadata_id: number | null;
    artist_mbid: string;
    title: string;
  };
  db.prepare(`
    INSERT OR IGNORE INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_metadata_id,
      artist_mbid, title
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    `${options.releaseGroupMbid}-release`,
    releaseGroup.id,
    options.releaseGroupMbid,
    releaseGroup.artist_metadata_id,
    releaseGroup.artist_mbid,
    releaseGroup.title,
  );
  const release = db.prepare(`
    SELECT id FROM AlbumEditions WHERE mbid = ?
  `).get(`${options.releaseGroupMbid}-release`) as { id: number };
  const providerItem = db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = ?
      AND entity_type = 'release'
      AND provider_id = ?
  `).get(options.provider, options.providerId) as { id: number };
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    ON CONFLICT(provider_edition_item_id, edition_id) DO UPDATE SET
      match_state = 'accepted',
      confidence = 1
  `).run(providerItem.id, release.id);

  if (!options.libraryClass) return;
  db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Artwork Test', '{}')
  `).run();
  if (options.libraryClass === "spatial") {
    db.prepare(`
      INSERT OR IGNORE INTO quality_profiles (
        name, cutoff, items, allowed_source_formats, preference_order
      ) VALUES ('Artwork Spatial', 'DOLBY_ATMOS', '["DOLBY_ATMOS"]', '["spatial"]', '["spatial"]')
    `).run();
  }
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles WHERE name = 'Artwork Test'
  `).get() as { id: number };
  const qualityProfile = db.prepare(`
    SELECT id
    FROM quality_profiles
    WHERE ${options.libraryClass === "spatial"
      ? "name = 'Artwork Spatial'"
      : "COALESCE(allowed_source_formats, '[]') NOT LIKE '%spatial%'"}
    ORDER BY id
    LIMIT 1
  `).get() as { id: number };
  const libraryName = `Artwork ${options.libraryClass} ${options.releaseGroupMbid}`;
  db.prepare(`
    INSERT OR IGNORE INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id
    ) VALUES (?, ?, ?, ?)
  `).run(
    libraryName,
    path.join(tempDir, "libraries", options.libraryClass, options.releaseGroupMbid),
    metadataProfile.id,
    qualityProfile.id,
  );
  const library = db.prepare(`
    SELECT id FROM Libraries WHERE name = ?
  `).get(libraryName) as { id: number };
  db.prepare(`
    INSERT OR IGNORE INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked,
      reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, releaseGroup.id);
  db.prepare(`
    INSERT OR IGNORE INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, release.id);
  const libraryRelease = db.prepare(`
    SELECT id FROM LibraryEditions WHERE library_id = ? AND edition_id = ?
  `).get(library.id, release.id) as { id: number };
  const releaseMatch = db.prepare(`
    SELECT id
    FROM ProviderEditionMatches
    WHERE provider_edition_item_id = ? AND edition_id = ?
  `).get(providerItem.id, release.id) as { id: number };
  db.prepare(`
    DELETE FROM AcquisitionPlans
    WHERE (library_id, edition_id) = (
      SELECT library_id, edition_id FROM LibraryEditions WHERE id = ?
    )
  `).run(libraryRelease.id);
  const plan = seedSelectedAcquisitionPlan(db, {
    libraryEditionId: libraryRelease.id,
    provider: options.provider,
  });
  db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
  `).run(plan.id, releaseMatch.id);
}

function linkProviderArtistArtworkCandidate(options: {
  artistMbid: string;
  provider: string;
  providerId: string;
}): void {
  const artist = dbModule.db.prepare(`
    SELECT id FROM ArtistMetadata WHERE mbid = ?
  `).get(options.artistMbid) as { id: number };
  const providerItem = dbModule.db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = ?
      AND entity_type = 'artist'
      AND provider_id = ?
  `).get(options.provider, options.providerId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerItem.id, artist.id);
}

function linkProviderVideoArtworkCandidate(options: {
  recordingId: number;
  provider: string;
  providerId: string;
}): void {
  const providerItem = dbModule.db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = ?
      AND entity_type = 'video'
      AND provider_id = ?
  `).get(options.provider, options.providerId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerItem.id, options.recordingId);
}

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  configModule = await import("../config/config.js");
  mediaCoverServiceModule = await import("./media-cover-service.js");
  mediaCoverImageModule = await import("./media-cover-image.js");
  mediaCoverImageModule.setArtworkHttpFetcher(async (url, init) => {
    const response = await globalThis.fetch(url, init);
    return { response, url: new URL(url) };
  });
  materializationModule = await import("./media-cover-materialization.js");
});

after(() => {
  mediaCoverImageModule?.setArtworkHttpFetcher(null);
  globalThis.fetch = originalFetch;
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("Servarr Metadata Server album artwork maps to the album MediaCover route", () => {
  const albumMbid = "album-with-canonical-cover";
  const remoteUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/cover.jpg";
  const artworkUrl = mediaCoverServiceModule.albumCoverLocalUrl({
    albumMbid,
    images: {
      Images: [
        {
          CoverType: "Cover",
          Url: remoteUrl,
          Width: 1200,
          Height: 1200,
        },
      ],
    },
  });

  assert.equal(
    artworkUrl,
    `/media-cover/Albums/${albumMbid}/cover.jpg?source=canonical&rev=${sourceRevision(remoteUrl)}`,
  );
});

test("Servarr Metadata Server selectors return raw URLs for durable storage", () => {
  const remoteUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/storage-cover.jpg";

  assert.equal(mediaCoverServiceModule.getServarrMetadataAlbumImageUrl({
    Images: [
      {
        CoverType: "Cover",
        Url: remoteUrl,
        Width: 1200,
        Height: 1200,
      },
    ],
  }), remoteUrl);
});

test("albumCoverLocalUrl emits local media-cover URL even without stored image URLs", () => {
  const albumMbid = "album-with-provider-id";
  const artworkUrl = mediaCoverServiceModule.albumCoverLocalUrl({
    albumMbid,
    images: {
      Images: [
        {
          CoverType: "Cover",
          Url: null,
        },
      ],
    },
  });

  assert.equal(artworkUrl, `/media-cover/Albums/${albumMbid}/cover.jpg?source=canonical`);
});

test("response URL mapping performs no filesystem stat scans", () => {
  const originalStatSync = fs.statSync;
  let statCalls = 0;
  (fs as any).statSync = (...args: Parameters<typeof fs.statSync>) => {
    statCalls += 1;
    return originalStatSync(...args);
  };

  try {
    assert.equal(
      mediaCoverServiceModule.albumCoverLocalUrl({
        albumMbid: "stat-free-album",
        images: { images: [] },
      }),
      "/media-cover/Albums/stat-free-album/cover.jpg?source=canonical",
    );
    assert.equal(
      mediaCoverServiceModule.mapArtistArtworkToLocalUrl({
        artistMbid: "stat-free-artist",
        servarrMetadataData: { images: [] },
      }),
      "/media-cover/stat-free-artist/poster.jpg?source=canonical",
    );
    assert.equal(
      mediaCoverServiceModule.videoCoverLocalUrl("stat-free-video"),
      "/media-cover/Videos/stat-free-video/cover.jpg",
    );
    assert.equal(statCalls, 0);
  } finally {
    (fs as any).statSync = originalStatSync;
  }
});

test("local artwork revisions are stable for one normalized source and change with the source", () => {
  const albumMbid = "revisioned-album";
  const firstSource = "https://example.test/artwork/first.jpg";
  const secondSource = "https://example.test/artwork/second.jpg";
  const map = (source: string) => mediaCoverServiceModule.mapAlbumArtworkToLocalUrl({
    albumMbid,
    servarrMetadataData: {
      images: [{ coverType: "Cover", url: source }],
    },
  });

  const first = map(firstSource);
  assert.equal(first, map(firstSource));
  assert.notEqual(first, map(secondSource));
  assert.equal(
    first,
    `/media-cover/Albums/${albumMbid}/cover.jpg?source=canonical&rev=${sourceRevision(firstSource)}`,
  );
  assert.equal(
    mediaCoverServiceModule.videoCoverLocalUrl("revisioned-video", firstSource),
    `/media-cover/Videos/revisioned-video/cover.jpg?rev=${sourceRevision(firstSource)}`,
  );
});

test("media-cover entity ids reject dot traversal segments", () => {
  assert.equal(mediaCoverServiceModule.normalizeMediaCoverEntityId("."), null);
  assert.equal(mediaCoverServiceModule.normalizeMediaCoverEntityId(".."), null);
  assert.equal(
    mediaCoverServiceModule.getMediaCoverFilePathFromUrl(
      "/media-cover/Albums/%2e%2e/cover.jpg",
    ),
    null,
  );
  assert.equal(
    mediaCoverServiceModule.getMediaCoverFilePathFromUrl(
      "/media-cover/Videos/%2e%2e/cover.jpg",
    ),
    null,
  );
});

test("provider artwork fallbacks only produce browser-renderable URLs", () => {
  assert.equal(
    mediaCoverServiceModule.renderableProviderArtworkUrl(
      "11111111-1111-1111-1111-111111111111",
      "tidal",
    ),
    "https://resources.tidal.com/images/11111111/1111/1111/1111/111111111111/320x320.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.renderableProviderArtworkUrl("/media-cover/Albums/album/cover.jpg", "tidal"),
    "/media-cover/Albums/album/cover.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.renderableProviderArtworkUrl("opaque-provider-id", "other-provider"),
    null,
  );
});

test("Servarr Metadata Server album artwork wins over cached provider fallback artwork", () => {
  const albumMbid = "album-with-provider-fallback";
  const servarrMetadataUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/Servarr Metadata Server-cover.jpg";
  const providerUrl = "https://resources.tidal.com/images/11111111/1111/1111/1111/111111111111/750x750.jpg";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(
      albumMbid,
      "artist-mbid",
      "provider Fallback Album",
      JSON.stringify([{ coverType: "Cover", url: providerUrl, source: "provider-fallback" }]),
    );

  const artworkUrl = mediaCoverServiceModule.albumCoverLocalUrl({
    albumMbid,
    images: {
      Images: [
        {
          CoverType: "Cover",
          Url: servarrMetadataUrl,
          Width: 1200,
          Height: 1200,
        },
      ],
    },
  });

  assert.equal(
    artworkUrl,
    `/media-cover/Albums/${albumMbid}/cover.jpg?source=canonical&rev=${sourceRevision(servarrMetadataUrl)}`,
  );
});

test("provider artwork ids resolve through the provider interface before caching", async () => {
  const providerModule = await import("../providers/index.js");
  const albumMbid = "provider-artwork-release-group";
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 255),
  }, 92).data;
  const fetchCalls: string[] = [];
  const artworkRequests: any[] = [];
  const providerUrl = "https://provider.example/artwork/provider-image-id.jpg";

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: "test-artwork-provider",
    name: "Test Artwork Provider",
    capabilities: {
      catalogSearch: false,
      artistCatalog: false,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: false,
      lossyStereo: false,
      losslessStereo: false,
      hiResStereo: false,
      spatialAudio: false,
      lyrics: false,
      musicVideos: false,
      videoPreviews: false,
      videoDownloads: false,
      artwork: true,
      editorialMetadata: false,
      providerIds: true,
    },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => { throw new Error("not implemented"); },
    getArtistAlbums: async () => [],
    getAlbum: async () => { throw new Error("not implemented"); },
    getAlbumTracks: async () => [],
    getTrack: async () => { throw new Error("not implemented"); },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 1,
      canAccessShell: false,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: false,
    }),
    getArtworkUrl: (request: any) => {
      artworkRequests.push(request);
      return providerUrl;
    },
  } as any);

  globalThis.fetch = (async (url: string | URL | Request) => {
    const text = String(url);
    fetchCalls.push(text);
    if (text.includes("coverartarchive.org")) {
      return new Response("", { status: 404 });
    }
    return new Response(image, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;

  const artworkUrl = await mediaCoverServiceModule.resolveAlbumArtwork({
    albumMbid,
    providerCandidates: [{
      provider: "test-artwork-provider",
      entityId: "provider-album-id",
      imageId: "provider-image-id",
    }],
  });

  assert.equal(artworkUrl, `/media-cover/Albums/${albumMbid}/cover.jpg`);
  assert.deepEqual(artworkRequests, [{
    entityType: "album",
    providerId: "provider-album-id",
    imageId: "provider-image-id",
    // The cached source is fetched at origin resolution; the UI proxies are
    // derived locally by writeResizedMediaCovers.
    size: "origin",
  }]);
  assert.equal(fetchCalls.includes(providerUrl), true);
  const albumCache = path.join(tempDir, "media-cover", "Albums", albumMbid);
  assert.equal(fs.existsSync(path.join(albumCache, "cover.jpg")), false);
  assert.equal(fs.existsSync(path.join(albumCache, "cover-500.jpg")), true);
  assert.equal(fs.existsSync(path.join(albumCache, "cover-250.jpg")), true);
  assert.equal(
    fs.existsSync(path.join(albumCache, "cover-1200.jpg")),
    false,
    "1200px is an embed-time cap, not a stored proxy",
  );
});

test("artwork preference controls whether canonical or provider album art is fetched first", async () => {
  const providerModule = await import("../providers/index.js");
  const canonicalUrl = "https://metadata.example/canonical-cover.jpg";
  const providerUrl = "https://provider.example/preferred-cover.jpg";
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 255),
  }, 92).data;
  const fetchCalls: string[] = [];

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: "preference-artwork-provider",
    name: "Preference Artwork Provider",
    capabilities: { artwork: true },
    getArtworkUrl: () => providerUrl,
  } as any);
  globalThis.fetch = (async (url: string | URL | Request) => {
    fetchCalls.push(String(url));
    return new Response(image, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;

  try {
    configModule.updateConfig("metadata", { artwork_preference: "provider" });
    const providerPreferred = await mediaCoverServiceModule.resolveAlbumArtwork({
      albumMbid: "provider-preference-release-group",
      servarrMetadataData: { images: [{ coverType: "Cover", url: canonicalUrl }] },
      providerCandidates: [{
        provider: "preference-artwork-provider",
        entityId: "provider-preference-album",
        imageId: "provider-preference-image",
      }],
    });
    assert.equal(providerPreferred, "/media-cover/Albums/provider-preference-release-group/cover.jpg");
    assert.deepEqual(fetchCalls, [providerUrl]);

    fetchCalls.length = 0;
    configModule.updateConfig("metadata", { artwork_preference: "canonical" });
    const canonicalPreferred = await mediaCoverServiceModule.resolveAlbumArtwork({
      albumMbid: "canonical-preference-release-group",
      servarrMetadataData: { images: [{ coverType: "Cover", url: canonicalUrl }] },
      providerCandidates: [{
        provider: "preference-artwork-provider",
        entityId: "canonical-preference-album",
        imageId: "canonical-preference-image",
      }],
    });
    assert.equal(canonicalPreferred, "/media-cover/Albums/canonical-preference-release-group/cover.jpg");
    assert.deepEqual(fetchCalls, [canonicalUrl]);
  } finally {
    configModule.updateConfig("metadata", { artwork_preference: "canonical" });
    globalThis.fetch = originalFetch;
  }
});

test("canonical artwork resolution falls through a dead metadata URL to Cover Art Archive", async () => {
  const albumMbid = "dead-metadata-cover-release-group";
  const metadataUrl = "https://metadata.example/dead-cover.jpg";
  const caaUrl = `https://coverartarchive.org/release-group/${albumMbid}/front`;
  const calls: string[] = [];
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 255),
  }, 92).data;

  globalThis.fetch = (async (url: string | URL | Request) => {
    const source = String(url);
    calls.push(source);
    return source === metadataUrl
      ? new Response("", { status: 404 })
      : new Response(image, { status: 200, headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;

  try {
    const artworkUrl = await mediaCoverServiceModule.resolveAlbumArtwork({
      albumMbid,
      servarrMetadataData: { images: [{ coverType: "Cover", url: metadataUrl }] },
    });
    assert.equal(artworkUrl, `/media-cover/Albums/${albumMbid}/cover.jpg`);
    assert.deepEqual(calls, [metadataUrl, caaUrl]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider video artwork ids resolve through the provider interface before caching", async () => {
  const providerModule = await import("../providers/index.js");
  const image = jpeg.encode({
    width: 1280,
    height: 720,
    data: Buffer.alloc(1280 * 720 * 4, 255),
  }, 92).data;
  const fetchCalls: string[] = [];
  const artworkRequests: any[] = [];
  const providerUrl = "https://provider.example/artwork/video-image-id.jpg";

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: "test-video-artwork-provider",
    name: "Test Video Artwork Provider",
    capabilities: {
      catalogSearch: false,
      artistCatalog: false,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: false,
      lossyStereo: false,
      losslessStereo: false,
      hiResStereo: false,
      spatialAudio: false,
      lyrics: false,
      musicVideos: true,
      videoPreviews: false,
      videoDownloads: false,
      artwork: true,
      editorialMetadata: false,
      providerIds: true,
    },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => { throw new Error("not implemented"); },
    getArtistAlbums: async () => [],
    getAlbum: async () => { throw new Error("not implemented"); },
    getAlbumTracks: async () => [],
    getTrack: async () => { throw new Error("not implemented"); },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 1,
      canAccessShell: false,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: false,
    }),
    getArtworkUrl: (request: any) => {
      artworkRequests.push(request);
      return providerUrl;
    },
  } as any);

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("video-artist-mbid", "Video Artist");
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_mbid, title, is_video, metadata_status, cover_image_id
    ) VALUES (?, ?, ?, ?, 1, 'provider_only', ?)
    RETURNING id
  `).get("provider-video-id", "video-recording-mbid", "video-artist-mbid", "Video Title", "video-image-id") as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, cover_id
    ) VALUES (?, 'video', ?, ?, ?)
  `).run( "test-video-artwork-provider", "provider-video-id", "Video Title", "video-image-id" );
  linkProviderVideoArtworkCandidate({
    recordingId: recording.id,
    provider: "test-video-artwork-provider",
    providerId: "provider-video-id",
  });

  globalThis.fetch = (async (url: string | URL | Request) => {
    fetchCalls.push(String(url));
    return new Response(image, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;

  assert.equal(mediaCoverServiceModule.videoCoverLocalUrl(recording.id), `/media-cover/Videos/${recording.id}/cover.jpg`);

  const artworkUrl = await mediaCoverServiceModule.resolveVideoArtwork({ videoId: recording.id });

  assert.equal(artworkUrl, `/media-cover/Videos/${recording.id}/cover.jpg`);
  assert.deepEqual(artworkRequests, [{
    entityType: "video",
    providerId: "provider-video-id",
    imageId: "video-image-id",
    size: "origin",
  }]);
  assert.deepEqual(fetchCalls, [providerUrl]);
  const videoCache = path.join(tempDir, "media-cover", "Videos", String(recording.id));
  assert.equal(fs.existsSync(path.join(videoCache, "cover.jpg")), false);
  assert.equal(fs.existsSync(path.join(videoCache, "cover-250.jpg")), true);
  assert.equal(fs.existsSync(path.join(videoCache, "cover-500.jpg")), false);
  assert.equal(
    mediaCoverServiceModule.videoCoverLocalUrl(recording.id),
    `/media-cover/Videos/${recording.id}/cover.jpg`,
  );
});

test("video cover proxies preserve source aspect ratio (no forced 3:2 crop)", async () => {
  const cases = [
    { label: "16:9", width: 1280, height: 720, videoId: "aspect-16x9-video" },
    { label: "3:2", width: 1080, height: 720, videoId: "aspect-3x2-video" },
    { label: "4:3", width: 800, height: 600, videoId: "aspect-4x3-video" },
  ] as const;

  for (const sample of cases) {
    const image = jpeg.encode({
      width: sample.width,
      height: sample.height,
      data: Buffer.alloc(sample.width * sample.height * 4, 180),
    }, 92).data;
    const sourceUrl = `https://provider.example/artwork/${sample.videoId}.jpg`;

    globalThis.fetch = (async () => new Response(image, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    })) as typeof fetch;

    try {
      const cached = await mediaCoverServiceModule.ensureCachedMediaCover({
        entityId: sample.videoId,
        coverEntity: "Video",
        coverType: "Cover",
        sourceUrl,
      });
      assert.equal(cached, `/media-cover/Videos/${sample.videoId}/cover.jpg`);

      const folder = path.join(tempDir, "media-cover", "Videos", sample.videoId);
      const outputPath=path.join(tempDir, "video-library", sample.videoId, "cover.jpg");
      assert.equal(await materializationModule.materializeMediaCoverToFile({entityId:sample.videoId,coverEntity:"Video",outputPath}),"written");
      const origin = jpeg.decode(fs.readFileSync(outputPath), { useTArray: true });
      const proxy250 = jpeg.decode(fs.readFileSync(path.join(folder, "cover-250.jpg")), { useTArray: true });

      assert.equal(origin.width, sample.width, `${sample.label} origin width`);
      assert.equal(origin.height, sample.height, `${sample.label} origin height`);
      assert.equal(fs.existsSync(path.join(folder, "cover-500.jpg")), false, `${sample.label} no 500 proxy`);
      assert.equal(proxy250.height, 250, `${sample.label} proxy-250 height`);

      const expected250Width = Math.max(1, Math.round(sample.width * 250 / sample.height));
      assert.equal(proxy250.width, expected250Width, `${sample.label} proxy-250 width`);

      const sourceRatio = sample.width / sample.height;
      assert.ok(
        Math.abs(proxy250.width / proxy250.height - sourceRatio) < 0.02,
        `${sample.label} proxy-250 must keep aspect (got ${proxy250.width}x${proxy250.height})`,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("ensureCachedMediaCover falls back to a lower-res YouTube thumbnail when hq720 404s", async () => {
  const videoId = "yt-fallback-video";
  const sourceUrl = "https://i.ytimg.com/vi/jZMTjKwOHWM/hq720.jpg";
  const image = jpeg.encode({
    width: 640,
    height: 480,
    data: Buffer.alloc(640 * 480 * 4, 120),
  }, 92).data;
  const requested: string[] = [];

  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    requested.push(href);
    if (/\/(hq720|maxresdefault)\.jpg/.test(href)) {
      return new Response("not found", { status: 404 });
    }
    if (/\/(sddefault|hqdefault)\.jpg/.test(href)) {
      return new Response(image, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const cached = await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: videoId,
      coverEntity: "Video",
      coverType: "Cover",
      sourceUrl,
    });
    assert.equal(cached, `/media-cover/Videos/${videoId}/cover.jpg`);
    assert.ok(requested.some((href) => href.includes("/hq720.jpg")), "hq720 should be attempted first");
    assert.ok(requested.some((href) => href.includes("/sddefault.jpg")), "sddefault fallback should serve the bytes");

    const folder = path.join(tempDir, "media-cover", "Videos", videoId);
    assert.ok(fs.existsSync(path.join(folder, "cover-250.jpg")), "proxy bytes are written via the fallback");

    // The source marker records the logical hq720 URL so a later request short-circuits.
    const marker = dbModule.db.prepare("SELECT source_url AS url FROM ArtworkSources WHERE cover_entity = 'Video' AND entity_id = ? AND cover_type = 'cover'").get(videoId) as { url: string };
    assert.equal(marker.url, sourceUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("video artwork replaces a related-video cache with the recording's YouTube still", async () => {
  const watchId = "08AUS7lfXCU";
  const wrongWatchId = "foXqHUopCJU";
  const image = jpeg.encode({
    width: 1280,
    height: 720,
    data: Buffer.alloc(1280 * 720 * 4, 140),
  }, 92).data;
  const requests: string[] = [];

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("video-watch-owner", "Video Watch Owner");
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      artist_mbid, title, is_video, metadata_status, youtube_video_id, cover_image_url
    ) VALUES (?, ?, 1, 'youtube', ?, ?)
    RETURNING id
  `).get(
    "video-watch-owner",
    "Distorted Light Beam",
    watchId,
    `https://i.ytimg.com/vi/${wrongWatchId}/hq720.jpg`,
  ) as { id: number };

  globalThis.fetch = (async (url: string | URL | Request) => {
    requests.push(String(url));
    return new Response(image, { status: 200, headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;

  try {
    const cached = await mediaCoverServiceModule.resolveVideoArtwork({ videoId: recording.id });
    assert.equal(cached, `/media-cover/Videos/${recording.id}/cover.jpg`);
    assert.equal(requests[0], `https://i.ytimg.com/vi/${watchId}/maxresdefault.jpg`);

    const marker = dbModule.db.prepare("SELECT source_url AS url FROM ArtworkSources WHERE cover_entity = 'Video' AND entity_id = ? AND cover_type = 'cover'").get(String(recording.id)) as { url: string };
    assert.equal(marker.url, `https://i.ytimg.com/vi/${watchId}/maxresdefault.jpg`);
    assert.deepEqual(
      dbModule.db.prepare("SELECT cover_image_url FROM Recordings WHERE id = ?").get(recording.id),
      { cover_image_url: `https://i.ytimg.com/vi/${watchId}/maxresdefault.jpg` },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider video artwork can resolve from provider id when no image id is stored", async () => {
  const providerModule = await import("../providers/index.js");
  const image = jpeg.encode({
    width: 1280,
    height: 720,
    data: Buffer.alloc(1280 * 720 * 4, 255),
  }, 92).data;
  const artworkRequests: any[] = [];
  const providerUrl = "https://provider.example/artwork/provider-video-without-image-id.jpg";

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: "test-video-provider-id-artwork-provider",
    name: "Test Video Provider Id Artwork Provider",
    capabilities: {
      catalogSearch: false,
      artistCatalog: false,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: false,
      lossyStereo: false,
      losslessStereo: false,
      hiResStereo: false,
      spatialAudio: false,
      lyrics: false,
      musicVideos: true,
      videoPreviews: false,
      videoDownloads: false,
      artwork: true,
      editorialMetadata: false,
      providerIds: true,
    },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => { throw new Error("not implemented"); },
    getArtistAlbums: async () => [],
    getAlbum: async () => { throw new Error("not implemented"); },
    getAlbumTracks: async () => [],
    getTrack: async () => { throw new Error("not implemented"); },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 1,
      canAccessShell: false,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: false,
    }),
    getArtworkUrl: (request: any) => {
      artworkRequests.push(request);
      return providerUrl;
    },
  } as any);

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("video-provider-id-artist-mbid", "Video Provider Id Artist");
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_mbid, title, is_video, metadata_status
    ) VALUES (?, ?, ?, ?, 1, 'provider_only')
    RETURNING id
  `).get("provider-video-without-image-id", "video-provider-id-recording-mbid", "video-provider-id-artist-mbid", "Provider Id Video") as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, 'video', ?, ?)
  `).run( "test-video-provider-id-artwork-provider", "provider-video-without-image-id", "Provider Id Video" );
  linkProviderVideoArtworkCandidate({
    recordingId: recording.id,
    provider: "test-video-provider-id-artwork-provider",
    providerId: "provider-video-without-image-id",
  });

  globalThis.fetch = (async () => new Response(image, {
    status: 200,
    headers: { "content-type": "image/jpeg" },
  })) as typeof fetch;

  assert.equal(mediaCoverServiceModule.videoCoverLocalUrl(recording.id), `/media-cover/Videos/${recording.id}/cover.jpg`);

  const artworkUrl = await mediaCoverServiceModule.resolveVideoArtwork({ videoId: recording.id });

  assert.equal(artworkUrl, `/media-cover/Videos/${recording.id}/cover.jpg`);
  assert.deepEqual(artworkRequests, [{
    entityType: "video",
    providerId: "provider-video-without-image-id",
    imageId: null,
    size: "origin",
  }]);
});

test("album artwork resolver caches Cover Art Archive artwork locally when metadata has no image", async () => {
  const albumMbid = "cover-art-archive-release-group";
  const calls: string[] = [];
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 255),
  }, 92).data;

  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(image, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;

  const artworkUrl = await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid });

  assert.equal(artworkUrl, `/media-cover/Albums/${albumMbid}/cover.jpg`);
  assert.deepEqual(calls, [`https://coverartarchive.org/release-group/${albumMbid}/front`]);
  assert.equal(fs.existsSync(path.join(tempDir, "media-cover", "Albums", albumMbid, "cover.jpg")), false);
  assert.equal(fs.existsSync(path.join(tempDir, "media-cover", "Albums", albumMbid, "cover-500.jpg")), true);
  assert.equal(fs.existsSync(path.join(tempDir, "media-cover", "Albums", albumMbid, "cover-250.jpg")), true);
  assert.equal(
    fs.existsSync(path.join(tempDir, "media-cover", "Albums", albumMbid, "cover-1200.jpg")),
    false,
    "1200px is an embed-time cap, not a stored proxy",
  );

  const secondArtworkUrl = await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid });
  assert.equal(secondArtworkUrl, artworkUrl);
  assert.equal(calls.length, 1);
});

test("provider-fulfilled canonical cache is stale once Servarr imagery exists", () => {
  const albumMbid = "stale-provider-fallback-cache";
  const providerUrl = "https://resources.tidal.com/images/aaaaaaaa/bbbb/cccc/dddd/eeeeeeeeeeee/750x750.jpg";
  const servarrUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/real-cover.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-250.jpg"), Buffer.alloc(32, 1));
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: providerUrl, preference: "canonical", fulfilledBy: "provider" }),
  );

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("stale-provider-artist", "Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(
      albumMbid,
      "stale-provider-artist",
      "Stale Provider Cache",
      JSON.stringify([{ coverType: "Cover", url: providerUrl, source: "provider-fallback" }]),
    );

  configModule.updateConfig("metadata", { artwork_preference: "canonical" });
  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"),
    true,
    "provider fallback stays current while no canonical image exists",
  );

  dbModule.db.prepare("UPDATE Albums SET images = ? WHERE mbid = ?").run(
    JSON.stringify([
      { coverType: "Cover", url: servarrUrl },
      { coverType: "Cover", url: providerUrl, source: "provider-fallback" },
    ]),
    albumMbid,
  );

  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"),
    false,
    "canonical preference must retry once Servarr/CAA imagery appears",
  );
});

test("canonical cache checks compare the selected source and isolate cover-type aliases", async () => {
  const albumMbid = "changed-canonical-source-album";
  const artistMbid = "cover-type-aware-artist";
  const oldUrl = "https://example.test/artwork/old-cover.jpg";
  const newUrl = "https://example.test/artwork/new-cover.jpg";
  const providerFanart = "https://provider.example/fanart.jpg";
  const bannerUrl = "https://example.test/artwork/banner.jpg";
  const landscapeUrl = "https://example.test/artwork/landscape.jpg";
  const albumFolder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const artistFolder = path.join(tempDir, "media-cover", artistMbid);

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name, images) VALUES (?, ?, ?)")
    .run(artistMbid, "Cover Type Artist", JSON.stringify([
      { coverType: "Banner", url: bannerUrl },
    ]));
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(albumMbid, artistMbid, "Changed Cover", JSON.stringify([
      { coverType: "Cover", url: newUrl },
    ]));
  fs.mkdirSync(albumFolder, { recursive: true });
  fs.writeFileSync(path.join(albumFolder, "cover-500.jpg"), Buffer.alloc(32, 1));
  fs.writeFileSync(
    path.join(albumFolder, ".cover.source.json"),
    JSON.stringify({ url: oldUrl, preference: "canonical", fulfilledBy: "canonical" }),
  );
  fs.mkdirSync(artistFolder, { recursive: true });
  fs.writeFileSync(path.join(artistFolder, "fanart-500.jpg"), Buffer.alloc(32, 1));
  fs.writeFileSync(
    path.join(artistFolder, ".fanart.source.json"),
    JSON.stringify({ url: providerFanart, preference: "canonical", fulfilledBy: "provider" }),
  );

  configModule.updateConfig("metadata", { artwork_preference: "canonical" });
  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"),
    false,
    "a canonical URL change must make the marker stale",
  );
  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(artistMbid, "Artist", "Fanart"),
    true,
    "a Banner must not masquerade as requested Fanart",
  );

  dbModule.db.prepare("UPDATE ArtistMetadata SET images = ? WHERE mbid = ?")
    .run(JSON.stringify([{ coverType: "Landscape", url: landscapeUrl }]), artistMbid);
  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(artistMbid, "Artist", "Fanart"),
    false,
    "Landscape is an intentional Fanart alias",
  );

  fs.writeFileSync(path.join(artistFolder, "poster-500.jpg"), Buffer.alloc(32, 2));
  fs.writeFileSync(
    path.join(artistFolder, ".poster.source.json"),
    JSON.stringify({ url: providerFanart, preference: "canonical", fulfilledBy: "provider" }),
  );
  dbModule.db.prepare("UPDATE ArtistMetadata SET images = ? WHERE mbid = ?")
    .run(JSON.stringify([{ coverType: "Headshot", url: newUrl }]), artistMbid);
  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(artistMbid, "Artist", "Poster"),
    false,
    "Headshot is an intentional profile alias for Poster",
  );
});

test("normalized canonical sources do not create a permanent stale-marker loop", () => {
  const albumMbid = "normalized-canonical-marker-album";
  const artistMbid = "normalized-canonical-marker-artist";
  const rawUrl = "https://i.ytimg.com/vi/normalized-source/hq720.jpg?sqp=cropped";
  const normalizedUrl = "https://i.ytimg.com/vi/normalized-source/hq720.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Normalized Marker Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(
      albumMbid,
      artistMbid,
      "Normalized Marker Album",
      JSON.stringify([{ coverType: "Cover", url: rawUrl }]),
    );
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), Buffer.alloc(32, 1));
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: normalizedUrl, preference: "canonical", fulfilledBy: "canonical" }),
  );

  configModule.updateConfig("metadata", { artwork_preference: "canonical" });
  assert.equal(
    mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"),
    true,
  );
});

test("provider source changes invalidate markers, replace fallback evidence, and revise local URLs", async () => {
  const providerModule = await import("../providers/index.js");
  const providerId = "provider-artwork-source-change";
  const albumMbid = "provider-source-change-album";
  const artistMbid = "provider-source-change-artist";
  const oldUrl = "https://provider.example/artwork/old-provider-cover.jpg";
  const newUrl = "https://provider.example/artwork/new-provider-cover.jpg";
  const canonicalUrl = "https://example.test/artwork/provider-source-canonical.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 199),
  }, 90).data;

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: providerId,
    name: "Provider Artwork Source Change",
    capabilities: { artwork: true },
    getArtworkUrl: (request: any) => request.imageId || null,
  } as any);
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Provider Source Change Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(
      albumMbid,
      artistMbid,
      "Provider Source Change Album",
      JSON.stringify([
        { coverType: "Cover", url: canonicalUrl },
        { coverType: "Cover", url: oldUrl, source: "provider-fallback" },
      ]),
    );
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, cover_id
    ) VALUES (?, 'release', ?, ?)
  `).run( providerId, "provider-source-change-offer", newUrl );
  linkProviderArtworkCandidate({
    releaseGroupMbid: albumMbid,
    provider: providerId,
    providerId: "provider-source-change-offer",
    libraryClass: "stereo",
  });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), Buffer.alloc(32, 1));
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: oldUrl, preference: "provider", fulfilledBy: "provider" }),
  );

  const priorFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(image, {
    status: 200,
    headers: { "content-type": "image/jpeg" },
  })) as typeof fetch;
  configModule.updateConfig("metadata", { artwork_preference: "provider" });
  try {
    const tidalAssetId = "11111111-2222-3333-4444-555555555555";
    const tidalOrigin = "https://resources.tidal.com/images/11111111/2222/3333/4444/555555555555/origin.jpg";
    assert.equal(
      mediaCoverServiceModule.mapAlbumArtworkToLocalUrl({
        albumMbid: "raw-tidal-revision-album",
        providerCandidates: [{ provider: "tidal", imageId: tidalAssetId }],
      }),
      `/media-cover/Albums/raw-tidal-revision-album/cover.jpg?source=provider&rev=${sourceRevision(tidalOrigin)}`,
      "renderable provider asset ids must participate in the revision identity",
    );
    assert.equal(
      mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"),
      false,
      "the live provider asset must invalidate the old provider marker",
    );
    const candidates = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(albumMbid);
    assert.equal(
      mediaCoverServiceModule.albumCoverLocalUrl({
        albumMbid,
        images: {
          images: [
            { coverType: "Cover", url: canonicalUrl },
            { coverType: "Cover", url: oldUrl, source: "provider-fallback" } as any,
          ],
        },
        providerCandidates: candidates,
      }),
      `/media-cover/Albums/${albumMbid}/cover.jpg?source=provider&rev=${sourceRevision(newUrl)}`,
    );

    await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid });
    const stored = dbModule.db.prepare("SELECT images FROM Albums WHERE mbid = ?")
      .get(albumMbid) as { images: string };
    const storedImages = JSON.parse(stored.images);
    assert.equal(
      storedImages.some((entry: any) => entry.source === "provider-fallback" && entry.url === newUrl),
      true,
    );
    assert.equal(
      storedImages.some((entry: any) => entry.source === "provider-fallback" && entry.url === oldUrl),
      false,
    );
    assert.equal(
      mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"),
      true,
    );
  } finally {
    globalThis.fetch = priorFetch;
    configModule.updateConfig("metadata", { artwork_preference: "canonical" });
  }
});

test("oversized cached derivatives fall back to the smaller original", () => {
  const folder = path.join(tempDir, "media-cover", "Albums", "oversized-proxy");
  fs.mkdirSync(folder, { recursive: true });
  const original = path.join(folder, "cover.jpg");
  const derivative = path.join(folder, "cover-500.jpg");
  fs.writeFileSync(original, Buffer.alloc(100, 1));
  fs.writeFileSync(derivative, Buffer.alloc(150, 2));

  assert.equal(
    mediaCoverServiceModule.resolveMediaCoverFilePath(folder, "cover-500.jpg"),
    original,
  );
});

test("stable poster.jpg alias resolves to the largest UI derivative", () => {
  const folder = path.join(tempDir, "media-cover", "artist-poster-alias");
  fs.mkdirSync(folder, { recursive: true });
  const poster500 = path.join(folder, "poster-500.jpg");
  const poster250 = path.join(folder, "poster-250.jpg");
  fs.writeFileSync(poster500, Buffer.alloc(120, 1));
  fs.writeFileSync(poster250, Buffer.alloc(40, 2));

  assert.equal(
    mediaCoverServiceModule.resolveMediaCoverFilePath(folder, "poster.jpg"),
    poster500,
  );
  assert.equal(
    mediaCoverServiceModule.getMediaCoverFilePathFromUrl("/media-cover/artist-poster-alias/poster.jpg"),
    poster500,
  );
});

test("getCachedMediaCoverSourceUrlFromLocalUrl returns remote origin from source marker", () => {
  const albumMbid = "origin-source-album-mbid";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), Buffer.alloc(80, 1));
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: "https://resources.tidal.com/images/abcd/origin.jpg" }),
  );

  assert.equal(
    mediaCoverServiceModule.getCachedMediaCoverSourceUrlFromLocalUrl(
      `/media-cover/Albums/${albumMbid}/cover.jpg`,
    ),
    "https://resources.tidal.com/images/abcd/origin.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.getCachedMediaCoverSourceUrlFromLocalUrl(
      `/media-cover/Albums/${albumMbid}/cover-500.jpg`,
    ),
    "https://resources.tidal.com/images/abcd/origin.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.getCachedMediaCoverSourceUrlFromLocalUrl(
      `/media-cover/Albums/missing-album/cover.jpg`,
    ),
    null,
  );
});

test("artist profile selectors never fall back to Fanart or Banner", () => {
  const fanartUrl = "https://images.lidarr.audio/cache/https://example.test/fanart.jpg";
  const bannerUrl = "https://images.lidarr.audio/cache/https://example.test/banner.jpg";
  const posterUrl = "https://images.lidarr.audio/cache/https://example.test/poster.jpg";

  assert.equal(
    mediaCoverServiceModule.getServarrMetadataArtistImageUrl({
      Images: [
        { CoverType: "Banner", Url: bannerUrl, Width: 1381, Height: 575 },
        { CoverType: "Fanart", Url: fanartUrl, Width: 1920, Height: 1080 },
        { CoverType: "Poster", Url: posterUrl, Width: 1000, Height: 1000 },
      ],
    }),
    posterUrl,
  );

  assert.equal(
    mediaCoverServiceModule.getServarrMetadataArtistImageUrl({
      Images: [
        { CoverType: "Banner", Url: bannerUrl, Width: 1381, Height: 575 },
        { CoverType: "Fanart", Url: fanartUrl, Width: 1920, Height: 1080 },
      ],
    }),
    null,
  );

  assert.equal(
    mediaCoverServiceModule.getServarrMetadataArtistImageUrl({
      Images: [
        { CoverType: "Banner", Url: bannerUrl, Width: 1381, Height: 575 },
        { CoverType: "Fanart", Url: fanartUrl, Width: 1920, Height: 1080 },
      ],
    }, ["Fanart"]),
    fanartUrl,
  );

  assert.equal(
    mediaCoverServiceModule.getServarrMetadataArtistImageUrl({
      Images: [
        { CoverType: "Banner", Url: bannerUrl, Width: 1381, Height: 575 },
        { CoverType: "Poster", Url: posterUrl, Width: 1000, Height: 1000 },
      ],
    }, ["Fanart", "Background", "Landscape"]),
    null,
    "missing Fanart must not fall back to an unrelated Banner or Poster",
  );
});

test("artist provider artwork candidates follow streaming.provider_priority", async () => {
  const providerModule = await import("../providers/index.js");
  const artistMbid = "artist-priority-art-mbid";
  const { db } = dbModule;

  for (const id of ["priority-art-tidal", "priority-art-spotify"]) {
    providerModule.streamingProviderManager.registerStreamingProvider({
      id,
      name: id,
      capabilities: { artwork: true },
      getArtworkUrl: () => null,
    } as any);
  }

  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Priority Art Artist");
  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, cover_id, updated_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run( "priority-art-spotify", "artist", "spotify-artist-1", "spotify-pic", "2026-01-02T00:00:00Z" );
  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, cover_id, updated_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run( "priority-art-tidal", "artist", "tidal-artist-1", "tidal-pic", "2026-01-01T00:00:00Z" );
  linkProviderArtistArtworkCandidate({
    artistMbid,
    provider: "priority-art-spotify",
    providerId: "spotify-artist-1",
  });
  linkProviderArtistArtworkCandidate({
    artistMbid,
    provider: "priority-art-tidal",
    providerId: "tidal-artist-1",
  });

  try {
    configModule.updateConfig("streaming", {
      provider_priority: ["priority-art-tidal", "priority-art-spotify"],
    });

    const candidates = mediaCoverServiceModule.loadArtistProviderArtworkCandidates(artistMbid);
    assert.deepEqual(
      candidates.map((candidate) => ({ provider: candidate.provider, imageId: candidate.imageId })),
      [
        { provider: "priority-art-tidal", imageId: "tidal-pic" },
        { provider: "priority-art-spotify", imageId: "spotify-pic" },
      ],
    );
  } finally {
    configModule.updateConfig("streaming", { provider_priority: [] });
  }
});

test("album provider artwork candidates prefer nonspatial plans, then spatial plans, then other matches", () => {
  const { db } = dbModule;
  const albumMbid = "album-slot-art-mbid";
  const artistMbid = "album-slot-art-artist";

  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Slot Art Artist");
  db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(albumMbid, artistMbid, "Slot Art Album");

  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, cover_id, updated_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run( "tidal", "release", "stereo-album-1", "stereo-cover", "2026-01-01T00:00:00Z" );
  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, cover_id, updated_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run( "spotify", "release", "spatial-album-1", "spatial-cover", "2026-01-02T00:00:00Z" );
  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, cover_id, updated_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run( "apple-music", "release", "other-album-1", "other-cover", "2026-01-03T00:00:00Z" );

  linkProviderArtworkCandidate({
    releaseGroupMbid: albumMbid,
    provider: "tidal",
    providerId: "stereo-album-1",
    libraryClass: "stereo",
  });
  linkProviderArtworkCandidate({
    releaseGroupMbid: albumMbid,
    provider: "spotify",
    providerId: "spatial-album-1",
    libraryClass: "spatial",
  });
  linkProviderArtworkCandidate({
    releaseGroupMbid: albumMbid,
    provider: "apple-music",
    providerId: "other-album-1",
  });

  const withStereo = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(albumMbid);
  assert.deepEqual(
    withStereo.map((candidate) => ({ provider: candidate.provider, entityId: candidate.entityId, imageId: candidate.imageId })),
    [
      { provider: "tidal", entityId: "stereo-album-1", imageId: "stereo-cover" },
      { provider: "spotify", entityId: "spatial-album-1", imageId: "spatial-cover" },
      { provider: "apple-music", entityId: "other-album-1", imageId: "other-cover" },
    ],
  );

  db.prepare(`
    UPDATE AcquisitionPlans
    SET state = 'stale'
    WHERE id IN (
      SELECT plan.id
      FROM SelectedAcquisitionPlans plan
      JOIN LibraryEditions library_release ON library_release.id = plan.library_edition_id
      JOIN Libraries library ON library.id = library_release.library_id
      WHERE library.name = ?
    )
  `).run(`Artwork stereo ${albumMbid}`);
  const spatialOnly = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(albumMbid);
  assert.equal(spatialOnly[0]?.provider, "spotify");
  assert.equal(spatialOnly[0]?.imageId, "spatial-cover");
});

test("Bad Blood artwork ranks the title-close accepted release ahead of another edition", () => {
  const { db } = dbModule;
  const albumMbid = "bf37b1a0-d94f-4230-b2c7-09b17f9f8a68";
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(albumMbid, artistMbid, "Bad Blood");
  const insert = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, cover_id
    ) VALUES ('apple-music', 'release', ?, ?, ?)
  `);
  insert.run("1705033078", "Pompeii MMXXIII", "pompeii-cover");
  insert.run(
    "1710633308",
    "Bad Blood X (10th Anniversary Edition)",
    "bad-blood-cover",
  );
  linkProviderArtworkCandidate({
    releaseGroupMbid: albumMbid,
    provider: "apple-music",
    providerId: "1705033078",
  });
  linkProviderArtworkCandidate({
    releaseGroupMbid: albumMbid,
    provider: "apple-music",
    providerId: "1710633308",
  });

  const candidates = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(albumMbid);
  assert.equal(candidates[0]?.entityId, "1710633308");
  assert.equal(candidates[0]?.imageId, "bad-blood-cover");
  assert.equal(candidates[1]?.entityId, "1705033078");
});

test("stale provider cache still serves existing derivatives while upgrade is pending", () => {
  const albumMbid = "stale-but-serve-album";
  const providerUrl = "https://resources.tidal.com/images/aaaaaaaa/bbbb/cccc/dddd/eeeeeeeeeeee/750x750.jpg";
  const servarrUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/real-cover.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), Buffer.alloc(64, 1));
  fs.writeFileSync(path.join(folder, "cover-250.jpg"), Buffer.alloc(32, 1));
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: providerUrl, preference: "canonical", fulfilledBy: "provider" }),
  );

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("stale-but-serve-artist", "Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(
      albumMbid,
      "stale-but-serve-artist",
      "Stale But Serve",
      JSON.stringify([
        { coverType: "Cover", url: servarrUrl },
        { coverType: "Cover", url: providerUrl, source: "provider-fallback" },
      ]),
    );

  configModule.updateConfig("metadata", { artwork_preference: "canonical" });
  assert.equal(mediaCoverServiceModule.isArtworkPreferenceCacheCurrent(albumMbid, "Album", "Cover"), false);
  assert.equal(
    mediaCoverServiceModule.resolveMediaCoverFilePath(folder, "cover.jpg"),
    path.join(folder, "cover-500.jpg"),
  );
  assert.equal(fs.existsSync(path.join(folder, "cover-500.jpg")), true);
});

test("ensureCachedMediaCover keeps prior files when a canonical upgrade fetch fails", async () => {
  const albumMbid = "failed-upgrade-retention-album";
  const providerUrl = "https://resources.tidal.com/images/bbbbbbbb/cccc/dddd/eeee/ffffffffffff/750x750.jpg";
  const canonicalUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/upgrade-cover.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 255),
  }, 92).data;

  globalThis.fetch = (async (url: string | URL | Request) => {
    const source = String(url);
    if (source === providerUrl) {
      return new Response(image, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  try {
    const initialUrl = await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: albumMbid,
      coverEntity: "Album",
      coverType: "Cover",
      sourceUrl: providerUrl,
      fulfilledBy: "provider",
    });
    assert.equal(initialUrl, `/media-cover/Albums/${albumMbid}/cover.jpg`);
    assert.equal(fs.existsSync(path.join(folder, "cover-500.jpg")), true);
    assert.equal(fs.existsSync(path.join(folder, "cover-250.jpg")), true);

    const failedUpgrade = await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: albumMbid,
      coverEntity: "Album",
      coverType: "Cover",
      sourceUrl: canonicalUrl,
      fulfilledBy: "canonical",
    });
    assert.equal(failedUpgrade, null);
    assert.equal(fs.existsSync(path.join(folder, "cover-500.jpg")), true);
    assert.equal(fs.existsSync(path.join(folder, "cover-250.jpg")), true);
    const marker = dbModule.db.prepare("SELECT source_url AS url, fulfilled_by AS fulfilledBy FROM ArtworkSources WHERE cover_entity = 'Album' AND entity_id = ? AND cover_type = 'cover'").get(albumMbid) as { url: string; fulfilledBy: string };
    assert.equal(marker.url, providerUrl);
    assert.equal(marker.fulfilledBy, "provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ensureCachedMediaCover keeps prior files when a successful fetch cannot be decoded", async () => {
  const albumMbid = "failed-decode-retention-album";
  const providerUrl = "https://resources.tidal.com/images/cccccccc/dddd/eeee/ffff/000000000000/750x750.jpg";
  const badCanonicalUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/example/bad-cover.bin";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const image = jpeg.encode({
    width: 600,
    height: 600,
    data: Buffer.alloc(600 * 600 * 4, 255),
  }, 92).data;

  globalThis.fetch = (async (url: string | URL | Request) => {
    const source = String(url);
    if (source === providerUrl) {
      return new Response(image, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    if (source === badCanonicalUrl) {
      return new Response(Buffer.from("not-an-image"), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: albumMbid,
      coverEntity: "Album",
      coverType: "Cover",
      sourceUrl: providerUrl,
      fulfilledBy: "provider",
    });

    const failedUpgrade = await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: albumMbid,
      coverEntity: "Album",
      coverType: "Cover",
      sourceUrl: badCanonicalUrl,
      fulfilledBy: "canonical",
    });
    assert.equal(failedUpgrade, null);
    assert.equal(fs.existsSync(path.join(folder, "cover-500.jpg")), true);
    assert.equal(fs.existsSync(path.join(folder, "cover-250.jpg")), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("corrupt WebP responses are rejected instead of persisting an unusable master", async () => {
  const albumMbid = "webp-master-retention-album";
  const sourceUrl = "https://example.test/master.webp";
  const bytes = Buffer.from("RIFF0000WEBPVP8 unsupported-fixture", "utf8");
  globalThis.fetch = (async () => new Response(bytes, {
    status: 200,
    headers: { "content-type": "image/webp" },
  })) as typeof fetch;
  try {
    const localUrl = await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: albumMbid,
      coverEntity: "Album",
      coverType: "Cover",
      sourceUrl,
      fulfilledBy: "canonical",
    });
    assert.equal(localUrl, null);
    const master = path.join(tempDir, "media-cover", "Albums", albumMbid, "cover.webp");
    assert.equal(fs.existsSync(master), false);
    assert.equal(fs.existsSync(path.join(path.dirname(master), "cover-500.jpg")), false);
    assert.equal(mediaCoverServiceModule.getSelectedArtworkSource(albumMbid,"Album","cover"),null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cached sidecar sync replaces equal-length wrong artwork using SHA-256", () => {
  const albumMbid = "equal-size-sidecar-album";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const sidecar = path.join(tempDir, "library", albumMbid, "cover.jpg");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(path.dirname(sidecar), { recursive: true });
  fs.writeFileSync(path.join(folder, "cover.jpg"), Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(sidecar, Buffer.from([4, 3, 2, 1]));

  assert.equal(
    mediaCoverServiceModule.syncCachedMediaCoverToFile({
      entityId: albumMbid,
      coverEntity: "Album",
      coverTypes: "cover",
      outputPath: sidecar,
    }),
    "written",
  );
  assert.deepEqual(fs.readFileSync(sidecar), Buffer.from([1, 2, 3, 4]));
  assert.equal(
    mediaCoverServiceModule.syncCachedMediaCoverToFile({
      entityId: albumMbid,
      coverEntity: "Album",
      coverTypes: "cover",
      outputPath: sidecar,
    }),
    "unchanged",
  );
});

test("cached sidecar sync preserves the prior file when atomic replacement fails", () => {
  const albumMbid = "failed-atomic-sidecar-album";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const sidecarFolder = path.join(tempDir, "library", albumMbid);
  const sidecar = path.join(sidecarFolder, "cover.jpg");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(sidecarFolder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover.jpg"), Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(sidecar, Buffer.from([4, 3, 2, 1]));

  const originalRenameSync = fs.renameSync;
  fs.renameSync = (() => {
    throw new Error("simulated atomic replacement failure");
  }) as typeof fs.renameSync;
  try {
    assert.throws(
      () => mediaCoverServiceModule.syncCachedMediaCoverToFile({
        entityId: albumMbid,
        coverEntity: "Album",
        coverTypes: "cover",
        outputPath: sidecar,
      }),
      /simulated atomic replacement failure/,
    );
  } finally {
    fs.renameSync = originalRenameSync;
  }

  assert.deepEqual(fs.readFileSync(sidecar), Buffer.from([4, 3, 2, 1]));
  assert.deepEqual(
    fs.readdirSync(sidecarFolder).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("normalizeArtworkUrl upgrades cropped YouTube, square Apple, and TIDAL 3:2 video thumbs", () => {
  assert.equal(
    mediaCoverServiceModule.normalizeArtworkUrl(
      "https://i.ytimg.com/vi/-oyOHAew3Bc/hq720.jpg?sqp=-oaymwEXCNUGEOADIAQqCwjVARCqCBh4INgESFo&rs=AOn4CLAJ8V-N1UzOLZFqL7WnPxzYz7h8pQ",
    ),
    "https://i.ytimg.com/vi/-oyOHAew3Bc/hq720.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.normalizeArtworkUrl(
      "https://is1-ssl.mzstatic.com/image/thumb/Video221/v4/c1/f2/33/c1f233cd-8f77-9d2f-8097-7d9ce47c627b/24UMGIM84106.crop.jpg/1080x1080mv.jpg",
    ),
    "https://is1-ssl.mzstatic.com/image/thumb/Video221/v4/c1/f2/33/c1f233cd-8f77-9d2f-8097-7d9ce47c627b/24UMGIM84106.crop.jpg/1920x1080mv.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.normalizeArtworkUrl("https://i.ytimg.com/vi/abc123/hq720.jpg"),
    "https://i.ytimg.com/vi/abc123/hq720.jpg",
  );
  assert.equal(
    mediaCoverServiceModule.normalizeArtworkUrl(
      "https://resources.tidal.com/images/238db1f8/3d1c/4810/bf02/df33c72315ab/1080x720.jpg",
    ),
    "https://resources.tidal.com/images/238db1f8/3d1c/4810/bf02/df33c72315ab/origin.jpg",
  );
  // Square album art must not be rewritten to origin.
  assert.equal(
    mediaCoverServiceModule.normalizeArtworkUrl(
      "https://resources.tidal.com/images/21824bc6/1cfd/44da/9f78/c400e83cf133/640x640.jpg",
    ),
    "https://resources.tidal.com/images/21824bc6/1cfd/44da/9f78/c400e83cf133/640x640.jpg",
  );
});

test("cached original path is origin, never a height proxy", async () => {
  const albumMbid = "origin-not-proxy-album";
  const sourceUrl = "https://example.test/origin-cover.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const image = jpeg.encode({
    width: 800,
    height: 800,
    data: Buffer.alloc(800 * 800 * 4, 180),
  }, 92).data;

  globalThis.fetch = (async () => new Response(image, {
    status: 200,
    headers: { "content-type": "image/jpeg" },
  })) as typeof fetch;
  try {
    await mediaCoverServiceModule.ensureCachedMediaCover({
      entityId: albumMbid,
      coverEntity: "Album",
      coverType: "Cover",
      sourceUrl,
      fulfilledBy: "canonical",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(fs.existsSync(path.join(folder, "cover.jpg")), false);
  assert.equal(fs.existsSync(path.join(folder, "cover-500.jpg")), true);
  assert.equal(fs.existsSync(path.join(folder, "cover-250.jpg")), true);
  assert.equal(fs.existsSync(path.join(folder, "cover-1200.jpg")), false);

  const originPath = mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(
    albumMbid,
    "Album",
    "cover",
  );
  assert.equal(originPath, null,"Unacquired artwork has only proxies, never an original");
});

test("renderCappedCoverBuffer downscales origin taller than 1200 and leaves smaller masters alone", () => {
  const tallPath = path.join(tempDir, "tall-origin.jpg");
  const shortPath = path.join(tempDir, "short-origin.jpg");
  fs.writeFileSync(tallPath, jpeg.encode({
    width: 1400,
    height: 1400,
    data: Buffer.alloc(1400 * 1400 * 4, 120),
  }, 92).data);
  fs.writeFileSync(shortPath, jpeg.encode({
    width: 800,
    height: 800,
    data: Buffer.alloc(800 * 800 * 4, 120),
  }, 92).data);

  const capped = mediaCoverServiceModule.renderCappedCoverBuffer(tallPath, 1200);
  assert.ok(capped);
  const decoded = jpeg.decode(capped, { useTArray: true });
  assert.equal(decoded.height, 1200);
  assert.equal(decoded.width, 1200);

  assert.equal(mediaCoverServiceModule.renderCappedCoverBuffer(shortPath, 1200), null);
});

test("edition artwork caches distinct accepted provider covers under exact release MBIDs", async () => {
  const providerModule = await import("../providers/index.js");
  const provider = "edition-art-provider";
  const firstUrl = "https://provider.example/edition-one.jpg";
  const secondUrl = "https://provider.example/edition-two.jpg";
  const firstImage = jpeg.encode({
    width: 32, height: 32, data: Buffer.alloc(32 * 32 * 4, 0x44),
  }, 90).data;
  const secondImage = jpeg.encode({
    width: 32, height: 32, data: Buffer.alloc(32 * 32 * 4, 0xbb),
  }, 90).data;

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: provider,
    name: "Edition artwork provider",
    capabilities: {
      catalogSearch: false, artistCatalog: false, followedArtists: false,
      audioPreviews: false, audioDownloads: false, lossyStereo: false,
      losslessStereo: false, hiResStereo: false, spatialAudio: false,
      lyrics: false, musicVideos: false, videoPreviews: false,
      videoDownloads: false, artwork: true, editorialMetadata: false,
      providerIds: true,
    },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => { throw new Error("not implemented"); },
    getArtistAlbums: async () => [],
    getAlbum: async () => { throw new Error("not implemented"); },
    getAlbumTracks: async () => [],
    getTrack: async () => { throw new Error("not implemented"); },
    getAuthStatus: async () => ({
      connected: true, tokenExpired: false, refreshTokenExpired: false,
      hoursUntilExpiry: 1, canAccessShell: false, canAccessLocalLibrary: false,
      remoteCatalogAvailable: true, canAuthenticate: false,
    }),
    getArtworkUrl: ({ providerId }: any) => providerId === "provider-edition-one" ? firstUrl : secondUrl,
  } as any);

  const artistMbid = "edition-art-artist";
  const groupMbid = "edition-art-group";
  dbModule.db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Edition Art Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(groupMbid, artistMbid, "Edition Art Album");
  const group = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = ?").get(groupMbid) as { id: number };
  const insertEdition = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?, ?)
  `);
  insertEdition.run("edition-art-one", group.id, groupMbid, artistMbid, "Edition One");
  insertEdition.run("edition-art-two", group.id, groupMbid, artistMbid, "Edition Two");
  const insertItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, cover_id)
    VALUES (?, 'release', ?, ?, ?)
    RETURNING id
  `);
  const itemOne = insertItem.get(provider, "provider-edition-one", "Edition One", "image-one") as { id: number };
  const itemTwo = insertItem.get(provider, "provider-edition-two", "Edition Two", "image-two") as { id: number };
  const edition = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?");
  const insertMatch = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `);
  insertMatch.run(itemOne.id, (edition.get("edition-art-one") as { id: number }).id);
  insertMatch.run(itemTwo.id, (edition.get("edition-art-two") as { id: number }).id);

  configModule.updateConfig("metadata", { artwork_preference: "provider" } as any);
  globalThis.fetch = (async (url: string | URL | Request) => new Response(
    String(url) === firstUrl ? firstImage : secondImage,
    { status: 200, headers: { "content-type": "image/jpeg" } },
  )) as typeof fetch;

  await mediaCoverServiceModule.resolveEditionArtwork({ releaseMbid: "edition-art-one" });
  await mediaCoverServiceModule.resolveEditionArtwork({ releaseMbid: "edition-art-two" });
  const firstOutput=path.join(tempDir,"edition-library","edition-art-one","cover.jpg");
  const secondOutput=path.join(tempDir,"edition-library","edition-art-two","cover.jpg");
  await materializationModule.materializeMediaCoverToFile({entityId:"edition-art-one",coverEntity:"Edition",outputPath:firstOutput});
  await materializationModule.materializeMediaCoverToFile({entityId:"edition-art-two",coverEntity:"Edition",outputPath:secondOutput});
  const firstPath = mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath("edition-art-one", "Edition", "cover");
  const secondPath = mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath("edition-art-two", "Edition", "cover");
  assert.equal(firstPath,firstOutput);
  assert.equal(secondPath,secondOutput);
  assert.notEqual(
    crypto.createHash("sha256").update(fs.readFileSync(firstPath!)).digest("hex"),
    crypto.createHash("sha256").update(fs.readFileSync(secondPath!)).digest("hex"),
  );
  assert.deepEqual(
    mediaCoverServiceModule.loadEditionProviderArtworkCandidates("edition-art-one")
      .map((candidate) => candidate.entityId),
    ["provider-edition-one"],
  );
});

test("edition artwork candidates put the exact current acquisition plan before other accepted matches", () => {
  const artistMbid = "edition-plan-art-artist";
  const groupMbid = "edition-plan-art-group";
  const selectedProvider = "selected-art-provider";
  const fallbackProvider = "preferred-fallback-art-provider";
  dbModule.db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Edition Plan Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(groupMbid, artistMbid, "Edition Plan Album");
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, cover_id)
    VALUES (?, 'release', ?, ?, ?)
  `).run(selectedProvider, "selected-edition", "Selected Edition", "selected-cover");
  linkProviderArtworkCandidate({
    releaseGroupMbid: groupMbid,
    provider: selectedProvider,
    providerId: "selected-edition",
    libraryClass: "stereo",
  });

  const release = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(`${groupMbid}-release`) as { id: number };
  const fallbackItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, cover_id)
    VALUES (?, 'release', ?, ?, ?)
    RETURNING id
  `).get(fallbackProvider, "fallback-edition", "Fallback Edition", "fallback-cover") as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'manual', 1, 'test', 1)
  `).run(fallbackItem.id, release.id);
  configModule.updateConfig("streaming", { provider_priority: [fallbackProvider, selectedProvider] } as any);

  const candidates = mediaCoverServiceModule.loadEditionProviderArtworkCandidates(`${groupMbid}-release`);
  assert.deepEqual(
    candidates.map((candidate) => candidate.entityId),
    ["selected-edition", "fallback-edition"],
  );
});

test("cover precache targets monitored albums, not catalogue-only albums", () => {
  const artistMbid = "precache-art-artist";
  const primaryMbid = "precache-art-primary";
  const appearsOnMbid = "precache-art-appears-on";
  const otherArtistMbid = "precache-art-other-artist";
  dbModule.db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Precache Artist");
  dbModule.db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(otherArtistMbid, "Other Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(primaryMbid, artistMbid, "Primary Album");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(appearsOnMbid, otherArtistMbid, "Appears On Compilation");
  const appearsOn = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = ?")
    .get(appearsOnMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (
      artist_mbid, release_group_id, release_group_mbid, relationship
    ) VALUES (?, ?, ?, 'featured')
  `).run(artistMbid, appearsOn.id, appearsOnMbid);

  const beforeMonitor = mediaCoverServiceModule.listArtistCoverPrecacheTargets(artistMbid);
  assert.deepEqual(beforeMonitor.albumMbids, []);
  assert.deepEqual(beforeMonitor.editions, []);

  dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, cover_id)
    VALUES ('precache-provider', 'release', 'appears-on-edition', 'Appears On', 'cover')
  `).run();
  linkProviderArtworkCandidate({
    releaseGroupMbid: appearsOnMbid,
    provider: "precache-provider",
    providerId: "appears-on-edition",
    libraryClass: "stereo",
  });

  const afterMonitor = mediaCoverServiceModule.listArtistCoverPrecacheTargets(artistMbid);
  assert.deepEqual(afterMonitor.albumMbids, [appearsOnMbid]);
  assert.equal(afterMonitor.editions.length, 0, "A single monitored edition shares the release-group cover");
});

test("cover precache lists edition covers only when two monitored editions share a release group", () => {
  const artistMbid = "precache-multi-edition-artist";
  const groupMbid = "precache-multi-edition-group";
  dbModule.db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Multi Edition Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(groupMbid, artistMbid, "Multi Edition Album");
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, cover_id)
    VALUES ('precache-multi-provider', 'release', 'standard-edition', 'Standard', 'cover-a')
  `).run();
  linkProviderArtworkCandidate({
    releaseGroupMbid: groupMbid,
    provider: "precache-multi-provider",
    providerId: "standard-edition",
    libraryClass: "stereo",
  });

  const oneEdition = mediaCoverServiceModule.listArtistCoverPrecacheTargets(artistMbid);
  assert.deepEqual(oneEdition.albumMbids, [groupMbid]);
  assert.equal(oneEdition.editions.length, 0);

  const group = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = ?").get(groupMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?, ?)
  `).run("precache-deluxe-edition", group.id, groupMbid, artistMbid, "Deluxe");
  const deluxe = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get("precache-deluxe-edition") as { id: number };
  const library = dbModule.db.prepare(`
    SELECT id FROM Libraries WHERE name = ?
  `).get(`Artwork stereo ${groupMbid}`) as { id: number };
  dbModule.db.prepare(`
    INSERT OR IGNORE INTO LibraryEditions (
      library_id, edition_id, selection_mode, representative, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, deluxe.id);

  const twoEditions = mediaCoverServiceModule.listArtistCoverPrecacheTargets(artistMbid);
  assert.equal(twoEditions.editions.length, 2);
  assert.deepEqual(
    twoEditions.editions.map((edition) => edition.releaseMbid).sort(),
    [`${groupMbid}-release`, "precache-deluxe-edition"].sort(),
  );
});

test("cover precache takes the newest hundred albums of an artist with many", () => {
  const { db } = dbModule;
  const artistMbid = "precache-large-artist";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Large')").run(artistMbid);
  const library = db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").get() as { id: number };
  const title = (index: number) => `precache-large-${String(index).padStart(3, "0")}`;
  for (let index = 0; index < 120; index += 1) {
    const album = db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, first_release_date) VALUES (?, ?, ?, ?)")
      .run(title(index), artistMbid, title(index), `${1900 + index}-01-01`).lastInsertRowid;
    const edition = db.prepare(`
      INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES (?, ?, ?, ?, ?)
    `).run(`${title(index)}-edition`, album, title(index), artistMbid, title(index)).lastInsertRowid;
    db.prepare(`
      INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, reason, curation_version)
      VALUES (?, ?, 'auto', 1, 'test', 1)
    `).run(library.id, edition);
  }

  assert.deepEqual(
    mediaCoverServiceModule.listArtistCoverPrecacheTargets(artistMbid).albumMbids,
    Array.from({ length: 100 }, (_, index) => title(119 - index)),
  );
});

test("a smaller cover blends the pixels it leaves out", async () => {
  const { prepareResizedMediaCovers } = await import("./media-cover-service.js");
  const width = 1000, height = 1000, data = Buffer.alloc(width * height * 4, 255);
  for (let pixel = 0; pixel < width * height; pixel += 2) data.fill(0, pixel * 4, pixel * 4 + 3);
  const [half] = prepareResizedMediaCovers(Buffer.alloc(1e6), ".jpg", [500], { width, height, data });
  const decoded = jpeg.decode(half.buffer);
  assert.equal(decoded.width, 500);
  for (const index of [0, 250 * 500 + 250, 499 * 500 + 499]) {
    assert.ok(Math.abs(decoded.data[index * 4] - 128) <= 4, `one-pixel stripes become grey, got ${decoded.data[index * 4]}`);
  }
});
