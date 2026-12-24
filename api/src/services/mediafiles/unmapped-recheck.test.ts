import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  resetActiveSchemaRows,
} from "../../test-support/active-schema-fixture.js";
import { writePcmWav } from "../../test-support/pcm-wav.js";
import type { AcoustIdIdentificationResult } from "./acoustid-identification-service.js";

const { tempDir } = prepareActiveSchemaEnv("unmapped-recheck");
const { db, dbModule } = await openActiveSchemaDb();
const { UnmappedFileRepository } = await import("../../repositories/mediafiles/UnmappedFileRepository.js");
const { UnmappedFilesService } = await import("./unmapped-files.js");
const { registerUnmappedMedia } = await import("./library-scan-root-review.js");
const { catalogProviderRegistry } = await import("../catalog/index.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

const ROOT = path.join(tempDir, "music");
const REL_MBID = "fe990411-1111-2222-3333-444444444444";
const incomingDir = path.join(ROOT, "The Who", `Maximum As & Bs [${REL_MBID}]`);
const incomingFile = path.join(incomingDir, "107 - My Generation (mono version).flac");

const tags = new Map<string, { tags: Record<string, string>; durationSeconds: number | null }>();

function makeService(): InstanceType<typeof UnmappedFilesService> {
  return new UnmappedFilesService(
    new UnmappedFileRepository(db),
    async () => ({ recordingIds: [] }) as unknown as AcoustIdIdentificationResult,
    async () => null,
    async (filePath) => tags.get(filePath) ?? { tags: {}, durationSeconds: null },
  );
}

beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(incomingDir, { recursive: true });
  fs.writeFileSync(incomingFile, "flac-bytes");
  tags.clear();

  resetActiveSchemaRows(db, ["commands", "TrackFiles", "Tracks", "Recordings", "AlbumEditions", "Albums", "ArtistMetadata", "UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);

  db.prepare(`INSERT INTO MetadataProfiles (id, name, release_type_policy) VALUES (1, 'Default', '{}')`).run();
  db.prepare(`
    INSERT INTO quality_profiles (
      id, name, allowed_source_formats, preference_order, cutoff,
      continue_upgrades, fallback_policy, output_format, transcode_policy
    ) VALUES (1, 'High', '["lossless"]', '["lossless"]', 'lossless', 0, 'none', '{}', 'preserve')
  `).run();
  db.prepare(`
    INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id, enabled)
    VALUES (1, 'Music', ?, 1, 1, 1)
  `).run(ROOT);
  db.prepare(`
    INSERT INTO ArtistMetadata (id, mbid, name, updated_at)
    VALUES (1, 'who-mbid', 'The Who', '2026-01-01 00:00:00')
  `).run();
});

test("recheckExistingUnmappedFiles skips unchanged unmapped files when artist catalog has not changed (#113)", async () => {
  const stats = fs.statSync(incomingFile);
  db.prepare(`
    INSERT INTO UnmappedFiles (
      id, file_path, relative_path, library_root, filename, extension,
      file_size, file_mtime_ms, detected_artist, detected_album, detected_track,
      reason, ignored, created_at, updated_at
    ) VALUES (
      1, ?, ?, 'music', ?, 'flac',
      ?, ?, 'The Who', 'Maximum As & Bs', 'My Generation (mono version)',
      'Auto-import: no match', 0, '2026-01-02 00:00:00', '2026-01-02 00:00:00'
    )
  `).run(
    incomingFile,
    path.relative(ROOT, incomingFile),
    path.basename(incomingFile),
    stats.size,
    stats.mtimeMs,
  );

  let parsedCount = 0;
  const service = new UnmappedFilesService(
    new UnmappedFileRepository(db),
    async () => ({ recordingIds: [] }) as unknown as AcoustIdIdentificationResult,
    async () => null,
    async () => {
      parsedCount++;
      return { tags: {}, durationSeconds: null };
    },
  );

  const summary = await service.recheckExistingUnmappedFiles();
  assert.equal(summary.skippedFolders, 1);
  assert.equal(summary.checkedFolders, 0);
  assert.equal(summary.queuedFiles, 0);
  assert.equal(parsedCount, 0, "unchanged file with unchanged artist catalog must not be re-parsed");

  const row = db.prepare("SELECT reason, updated_at FROM UnmappedFiles WHERE id = 1").get() as {
    reason: string;
    updated_at: string;
  };
  assert.equal(row.reason, "Auto-import: no match");
  assert.equal(row.updated_at, "2026-01-02 00:00:00");
});

test("recheckExistingUnmappedFiles re-evaluates and queues ImportUnmappedFiles after artist catalog updates (#113)", async () => {
  const stats = fs.statSync(incomingFile);
  db.prepare(`
    INSERT INTO UnmappedFiles (
      id, file_path, relative_path, library_root, filename, extension,
      file_size, file_mtime_ms, detected_artist, detected_album, detected_track,
      reason, ignored, created_at, updated_at
    ) VALUES (
      1, ?, ?, 'music', ?, 'flac',
      ?, ?, 'The Who', 'Maximum As & Bs', 'My Generation (mono version)',
      'No matching release found in catalog', 0, '2026-01-02 00:00:00', '2026-01-02 00:00:00'
    )
  `).run(
    incomingFile,
    path.relative(ROOT, incomingFile),
    path.basename(incomingFile),
    stats.size,
    stats.mtimeMs,
  );

  // Simulate catalog refresh adding the album, edition, recording, and track with a newer updated_at.
  db.prepare(`
    INSERT INTO Albums (id, mbid, artist_mbid, title, first_release_date, updated_at)
    VALUES (1, 'rg-who', 'who-mbid', 'Maximum As & Bs', '1984-01-01', '2026-01-03 00:00:00')
  `).run();
  db.prepare(`
    INSERT INTO AlbumEditions (
      id, mbid, release_group_id, release_group_mbid, artist_mbid,
      title, status, date, country, media_count, media, updated_at
    ) VALUES (
      10, ?, 1, 'rg-who', 'who-mbid',
      'Maximum As & Bs', 'Official', '1984-01-01', '["XE"]', 1, '[{"format":"CD"}]', '2026-01-03 00:00:00'
    )
  `).run(REL_MBID);
  db.prepare(`INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (100, 'rec-gen', 'My Generation (mono version)', 198000)`).run();
  db.prepare(`
    INSERT INTO Tracks (
      id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title, length_ms
    ) VALUES (1000, 'track-gen', 10, ?, 100, 'rec-gen', 1, 7, 'My Generation (mono version)', 198000)
  `).run(REL_MBID);

  tags.set(incomingFile, {
    tags: {
      MUSICBRAINZ_ALBUMID: REL_MBID,
      ALBUM: "Maximum As & Bs",
      ALBUMARTIST: "The Who",
      TITLE: "My Generation (mono version)",
      TRACK: "7",
    },
    durationSeconds: 197,
  });

  const summary = await makeService().recheckExistingUnmappedFiles();
  assert.equal(summary.skippedFolders, 0);
  assert.equal(summary.checkedFolders, 1);
  assert.equal(summary.queuedFiles, 1);

  const cmd = db.prepare(`
    SELECT payload FROM commands WHERE name = 'ImportUnmappedFiles'
  `).get() as { payload: string } | undefined;
  assert.ok(cmd, "ImportUnmappedFiles command should be queued for rename + retag");
  const payload = JSON.parse(cmd.payload) as {
    applyStandardTags?: boolean;
    canonical?: { editionId: number; mappings: Array<{ unmappedFileId: number; trackId: number }> };
  };
  assert.equal(payload.applyStandardTags, true);
  assert.equal(payload.canonical?.editionId, 10);
  assert.deepEqual(payload.canonical?.mappings, [{ unmappedFileId: 1, trackId: 1000 }]);
});

/** A folder with nothing but names, as a scan finds it. */
async function dropFolder(folder: string, files: string[]): Promise<void> {
  fs.rmSync(incomingDir, { recursive: true });
  fs.mkdirSync(path.join(ROOT, folder), { recursive: true });
  for (const file of files) {
    const filePath = path.join(ROOT, folder, file);
    writePcmWav(filePath);
    assert.equal(await registerUnmappedMedia({ path: filePath, rootPath: ROOT, libraryRoot: "music" }), true);
  }
}

const MIXTAPE = ["Adagio for Strings", "Of the Night", "Love Don't Live Here"];

async function withOnlineCatalog(run: (searches: string[]) => Promise<void>): Promise<void> {
  const original = catalogProviderRegistry.getActive;
  const searches: string[] = [];
  const album = { Id: "rg-mixtape", Title: "Other People’s Heartache", Type: "Album", SecondaryTypes: ["Mixtape/Street"], ReleaseDate: "2012-02-13" };
  catalogProviderRegistry.getActive = () => ({
    search: async (query: string) => {
      searches.push(query);
      return { artists: [{ id: "tribute-mbid", artistname: "Bastille Tribute Band" }, { id: "bastille-mbid", artistname: "Bastille" }] };
    },
    getArtist: async (id: string) => ({ id, artistname: "Bastille", sortname: "Bastille", type: "Group", images: [], Albums: [album] }),
    getArtistReleaseGroups: async () => [{ mbid: album.Id, title: album.Title }],
    getReleaseGroup: async (id: string) => ({
      id, title: album.Title, artistid: "bastille-mbid", type: "Album", secondarytypes: album.SecondaryTypes, releasedate: album.ReleaseDate, images: [],
      Releases: [{ Id: "mixtape-release", Title: album.Title, Status: "Official", Country: ["XW"], ReleaseDate: album.ReleaseDate, TrackCount: 3,
        Media: [{ Position: 1, Format: "Digital Media", Name: "" }],
        Tracks: MIXTAPE.map((title, index) => ({ Id: `t${index}`, RecordingId: `r${index}`, TrackName: title, TrackNumber: String(index + 1),
          TrackPosition: index + 1, MediumNumber: 1, DurationMs: 0 })) }],
    }),
  }) as unknown as ReturnType<typeof original>;
  try {
    await run(searches);
  } finally {
    catalogProviderRegistry.getActive = original;
  }
}

test("a scan imports a new folder that only has names, and looks its artist up when asked", async () => {
  await dropFolder("Bastille - Other Peoples Heartache (2012) [MP3]", MIXTAPE.map((title, index) => `${index + 1}. ${title.replace("'", "")}.mp3`));
  await withOnlineCatalog(async (searches) => {
    assert.equal((await makeService().recheckExistingUnmappedFiles()).queuedFiles, 0);
    assert.deepEqual(searches, [], "a scheduled scan does not add artists");

    assert.equal((await makeService().recheckExistingUnmappedFiles({ addNewArtists: true })).queuedFiles, 3);
    assert.deepEqual(searches, ["Bastille"]);
  });
  const { canonical } = JSON.parse((db.prepare("SELECT payload FROM commands WHERE name = 'ImportUnmappedFiles'").get() as { payload: string }).payload) as
    { canonical: { editionId: number; mappings: Array<{ unmappedFileId: number; trackId: number }> } };
  const placed = canonical.mappings.map(({ unmappedFileId, trackId }) => [
    (db.prepare("SELECT filename FROM UnmappedFiles WHERE id = ?").get(unmappedFileId) as { filename: string }).filename,
    (db.prepare("SELECT title FROM Tracks WHERE id = ?").get(trackId) as { title: string }).title,
  ]);
  assert.deepEqual(placed.sort(), [["1. Adagio for Strings.mp3", MIXTAPE[0]], ["2. Of the Night.mp3", MIXTAPE[1]], ["3. Love Dont Live Here.mp3", MIXTAPE[2]]]);
  assert.equal((db.prepare("SELECT name FROM ArtistMetadata WHERE mbid = 'bastille-mbid'").get() as { name: string }).name, "Bastille");
});

test("a scan does not replace a track the library already has", async () => {
  await dropFolder("Bastille/Other People's Heartache", MIXTAPE.map((title, index) => `0${index + 1} ${title}.mp3`));
  await withOnlineCatalog(() => makeService().recheckExistingUnmappedFiles({ addNewArtists: true }).then(() => undefined));
  db.prepare("DELETE FROM commands").run();
  const own = db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, library_root, file_type, library_id, release_group_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, filename, extension)
    SELECT album.artist_metadata_id, ?, 'track', 1, album.id, track.album_edition_id, track.id, track.recording_id,
      ? || track.position, 'x' || track.position, 'x', 'flac'
    FROM Tracks track JOIN AlbumEditions edition ON edition.id = track.album_edition_id JOIN Albums album ON album.id = edition.release_group_id
    WHERE track.position <= ?
  `);
  const rescan = async () => {
    db.prepare("UPDATE UnmappedFiles SET file_mtime_ms = NULL").run();
    return (await makeService().recheckExistingUnmappedFiles()).queuedFiles;
  };
  own.run(ROOT, path.join(ROOT, "owned-"), 2);
  assert.equal(await rescan(), 1);
  db.prepare("DELETE FROM TrackFiles").run();
  own.run(ROOT, path.join(ROOT, "owned-"), 3);
  assert.equal(await rescan(), 0);
  assert.equal((db.prepare("SELECT reason FROM UnmappedFiles LIMIT 1").get() as { reason: string }).reason, "Auto-import: The library already has these tracks");
});

test("a folder whose name says nothing is recognised by its track titles", async () => {
  await dropFolder("Bastille/OPH pt1", ["Bastille - Of the night.mp3", "Bastille - Love dont live here (ft. Rory).mp3", "Bastille - Adagio for strings.mp3"]);
  await withOnlineCatalog(async () => {
    const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
    await servarrMetadata.syncReleaseGroup("rg-mixtape", "bastille-mbid");
    await servarrMetadata.syncArtist("bastille-mbid");
    assert.equal((await makeService().recheckExistingUnmappedFiles()).queuedFiles, 3);
  });
});
