import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-replaced-files-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const { initDatabase, db } = await import("../../database.js");
initDatabase();
const configModule = await import("../config/config.js");
const { OrganizerService } = await import("./organizer.js");
const { LibraryFilesService } = await import("./library-files.js");
const { withAlbumFolders } = await import("../commands/disk-admission.js");
const { RECYCLE_BIN_DIR_NAME } = await import("./recycle-bin.js");

const library = path.join(tempDir, "library");
const music = path.join(library, "music");
const videos = path.join(library, "videos");
const staging = path.join(tempDir, "staging");
const organizer = OrganizerService as unknown as {
  moveFileCrossDevice(from: string, to: string): Promise<void>;
  placeVideo(from: string, to: string): Promise<void>;
};

function write(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function recycled(root: string): string[] {
  const bin = path.join(root, RECYCLE_BIN_DIR_NAME);
  return (fs.existsSync(bin) ? fs.readdirSync(bin, { recursive: true, withFileTypes: true }) : [])
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
}

beforeEach(() => {
  fs.rmSync(library, { recursive: true, force: true });
  const config = configModule.readConfig();
  config.path.music_path = music;
  config.path.spatial_path = path.join(library, "spatial");
  config.path.video_path = videos;
  config.monitoring.recycle_bin_days = 14;
  configModule.writeConfig(config);
  fs.mkdirSync(music, { recursive: true });
  fs.mkdirSync(videos, { recursive: true });
});

test("a file that an import replaces is in the recycle bin", async () => {
  const song = write(path.join(music, "Bastille", "Bad Blood", "01 - Pompeii.flac"), "old");
  await organizer.moveFileCrossDevice(write(path.join(staging, "1.flac"), "new"), song);
  assert.equal(fs.readFileSync(song, "utf8"), "new");
  assert.deepEqual(recycled(music), ["old"]);
});

test("a video stays when the one that should replace it cannot be converted", async () => {
  const clip = write(path.join(videos, "Bastille", "Pompeii.mp4"), "old");
  const download = write(path.join(staging, "clip.mkv"), "not a video");
  await assert.rejects(withAlbumFolders([staging, path.dirname(clip)], { role: "import", commandId: 0 },
    () => organizer.placeVideo(download, clip)), /conversion failed/);
  assert.equal(fs.readFileSync(clip, "utf8"), "old");
});

test("covers stay known while the library folder is not there", async () => {
  const cover = path.join(music, "Bastille", "Bad Blood", "cover.jpg");
  db.prepare(`
    INSERT INTO MetadataFiles (artist_id, relative_path, file_path, library_root, extension, type, file_type)
    VALUES ('1', ?, ?, 'music', 'jpg', 'AlbumImage', 'cover')
  `).run(path.relative(music, cover), cover);
  const rows = () => db.prepare("SELECT COUNT(*) FROM MetadataFiles").pluck().get();

  fs.rmSync(music, { recursive: true });
  assert.equal((await LibraryFilesService.pruneStaleTrackedAssets()).removed, 0);
  assert.equal(rows(), 1);

  write(path.join(music, "Bastille", "Bad Blood", "01 - Pompeii.flac"), "song");
  assert.equal((await LibraryFilesService.pruneStaleTrackedAssets()).removed, 1);
  assert.equal(rows(), 0);
});
