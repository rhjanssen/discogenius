import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-unmapped-acoustid-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let database: typeof import("../../database.js");
let serviceModule: typeof import("./unmapped-files.js");

before(async () => {
  database = await import("../../database.js");
  database.initDatabase();
  serviceModule = await import("./unmapped-files.js");
});

after(() => {
  database.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("unknown video suggestions come from canonical Recordings without consulting a provider", async () => {
  const artist = database.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-mbid', 'Bastille') RETURNING id
  `).get() as { id: number };
  database.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, artist_credit,
      length_ms, is_video
    ) VALUES (
      'video-recording-mbid', ?, 'artist-mbid', 'Pompeii',
      'Bastille', 220000, 1
    )
  `).run(artist.id);

  const videoFile = {
    id: 8,
    file_path: path.join(tempDir, "Pompeii.mp4"),
    relative_path: "Bastille/Pompeii.mp4",
    library_root: "videos",
    filename: "Pompeii.mp4",
    extension: "mp4",
    file_size: 100,
    duration: 220,
    bitrate: null,
    sample_rate: null,
    bit_depth: null,
    channels: null,
    codec: "h264",
    detected_artist: "Bastille",
    detected_album: null,
    detected_track: "Pompeii",
    audio_quality: null,
    reason: "unmatched",
    ignored: false,
  };
  const providerImport = {
    findMatchesForGroup: async () => {
      throw new Error("streaming provider must not identify manual imports");
    },
  };
  const service = new serviceModule.UnmappedFilesService(
    {} as any,
    providerImport as any,
  );
  const match = await service.findBestAlbumCandidate([videoFile] as any);

  assert.equal(match?.itemType, "video");
  assert.equal(match?.item?.mbid, "video-recording-mbid");
  assert.equal(match?.item?.title, "Pompeii");
  assert.equal(match?.matchType, "exact");
  assert.equal(match?.autoImportReady, false);
  assert.match(match?.rejections?.[0] || "", /destination Library and canonical MusicBrainz/);
});
