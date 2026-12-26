import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-canonical-fallbacks-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let libraryFilesModule: typeof import("./library-files.js");

before(async () => {
  dbModule = await import("../../database.js");
  configModule = await import("../config/config.js");
  libraryFilesModule = await import("./library-files.js");
  dbModule.initDatabase();
});

beforeEach(() => {
  const { db } = dbModule;
  for (const table of [
    "TrackFiles",
    "ProviderVideoMatches",
    "ProviderEditionMatches",
    "ProviderItems",
    "Recordings",
    "AlbumEditions",
    "Albums",
    "LibraryArtists",
    "ArtistMetadata",
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  configModule.updateConfig("path", {
    music_path: path.join(tempDir, "music"),
    spatial_path: path.join(tempDir, "spatial"),
    video_path: path.join(tempDir, "videos"),
    video_folder_layout: "separated",
  });
  configModule.updateConfig("naming", {
    artist_folder: "{artistName}",
    video_file: "{artistName} - {videoTitle} {{provider}-{mediaId}}",
  });
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("computeExpectedPath does not leak provider video title onto canonical MusicBrainz video", () => {
  const { db } = dbModule;
  const artistId = (db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-mbid-1', 'Bastille') RETURNING id
  `).get() as { id: number }).id;

  const canonicalVideoId = (db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-vid-mb', ?, 'artist-mbid-1', 'Unknown Video', 1, 'musicbrainz')
    RETURNING id
  `).get(artistId) as { id: number }).id;
  const canonicalOfferId = (db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'video', 'vid-mb', 'Leaked Provider Title')
    RETURNING id
  `).get() as { id: number }).id;
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(canonicalOfferId, canonicalVideoId);

  const canonicalPath = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 1,
    artist_metadata_id: artistId,
    file_path: path.join(tempDir, "videos", "Bastille", "old.mp4"),
    relative_path: path.join("Bastille", "old.mp4"),
    library_root: "videos",
    file_type: "video",
    extension: "mp4",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "vid-mb",
  } as any);

  assert.ok(canonicalPath.expectedPath);
  assert.equal(canonicalPath.expectedPath!.includes("Leaked Provider Title"), false);
  assert.equal(canonicalPath.expectedPath!.includes("Unknown Video"), true);

  // provider_catalog fallback remains intact when mbid IS NULL.
  const fallbackVideoId = (db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES (NULL, ?, 'artist-mbid-1', 'Unknown Video', 1, 'provider_catalog')
    RETURNING id
  `).get(artistId) as { id: number }).id;
  const fallbackOfferId = (db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'video', 'vid-fallback', 'Allowed Catalog Fallback Title')
    RETURNING id
  `).get() as { id: number }).id;
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(fallbackOfferId, fallbackVideoId);

  const fallbackPath = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 2,
    artist_metadata_id: artistId,
    file_path: path.join(tempDir, "videos", "Bastille", "old2.mp4"),
    relative_path: path.join("Bastille", "old2.mp4"),
    library_root: "videos",
    file_type: "video",
    extension: "mp4",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "vid-fallback",
  } as any);

  assert.ok(fallbackPath.expectedPath);
  assert.equal(fallbackPath.expectedPath!.includes("Allowed Catalog Fallback Title"), true);
});
