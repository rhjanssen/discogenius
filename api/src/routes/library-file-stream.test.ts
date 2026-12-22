import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import express from "express";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-file-stream-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;
const alacPath = path.join(tempDir, "track.m4a");
let dbModule: typeof import("../database.js");
let server: Server;
let url: string;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();
  if (hasFfmpeg) {
    spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=4", "-c:a", "alac", alacPath]);
  }
  const { db } = dbModule;
  const artistId = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-1', 'Bastille')").run().lastInsertRowid;
  const fileId = db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, library_id, file_path, relative_path, library_root, filename, extension, file_type, library_slot, codec)
    VALUES (?, (SELECT id FROM Libraries ORDER BY id LIMIT 1), ?, 'track.m4a', ?, 'track.m4a', 'm4a', 'track', 'stereo', 'ALAC')
  `).run(artistId, alacPath, tempDir).lastInsertRowid;

  const app = express();
  app.use("/mediaFile", (await import("./library-files.js")).default);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mediaFile/stream/${fileId}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("an ALAC file streams as it is, or as AAC for a browser that cannot decode it", { skip: !hasFfmpeg }, async () => {
  const original = Buffer.from(await (await fetch(url)).arrayBuffer());
  assert.deepEqual(original, fs.readFileSync(alacPath));

  const convert = async (query: string) => {
    const response = await fetch(`${url}?${query}`);
    assert.equal(response.status, 200);
    const converted = path.join(tempDir, "converted.mp4");
    fs.writeFileSync(converted, Buffer.from(await response.arrayBuffer()));
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name:format=duration", "-of", "json", converted], { encoding: "utf8" });
    const { streams, format } = JSON.parse(probe.stdout);
    return { codec: streams[0].codec_name, seconds: Math.round(Number(format.duration)) };
  };
  assert.deepEqual(await convert("compatible=1"), { codec: "aac", seconds: 4 });
  assert.deepEqual(await convert("compatible=1&start=3"), { codec: "aac", seconds: 1 });
});
