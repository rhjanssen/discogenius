import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import express from "express";
import type { TrackFileLyricsContract } from "../contracts/lyrics.js";
import type { TrackFileWaveformContract } from "../contracts/waveform.js";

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

test("the waveform of a file follows its loudness", { skip: !hasFfmpeg }, async () => {
  const waveformUrl = url.replace(/stream\/(\d+)$/u, "$1/waveform");
  const levels = async () => (await (await fetch(waveformUrl)).json() as TrackFileWaveformContract).levels;
  const steady = await levels();
  assert.ok(steady.length >= 50 && steady.length <= 160, `${steady.length} parts`);
  assert.ok(steady.every((level) => level > 0.9 && level <= 1), "a steady tone is as loud everywhere");

  const original = fs.readFileSync(alacPath);
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=4", "-af", "volume='if(lt(t,2),0.1,1)':eval=frame", "-c:a", "alac", alacPath]);
  const rising = await levels();
  assert.ok(rising[5] < 0.2, `the soft half is low: ${rising[5]}`);
  assert.ok(rising.at(-5)! > 0.9, `the loud half is high: ${rising.at(-5)}`);
  fs.writeFileSync(alacPath, original);

  assert.equal((await fetch(waveformUrl.replace(/\d+\/waveform$/u, "999/waveform"))).status, 404);
});

test("the lyrics of a file come from its sidecar, in playing order and without LRC tags", async () => {
  const lyricsUrl = url.replace(/stream\/(\d+)$/u, "$1/lyrics");
  const lyrics = async () => await (await fetch(lyricsUrl)).json() as TrackFileLyricsContract;
  const lrc = path.join(tempDir, "track.lrc");
  const plain = path.join(tempDir, "track.txt");
  assert.deepEqual(await lyrics(), { synchronized: false, lines: [] });

  fs.writeFileSync(plain, "First line\n\nSecond verse\n");
  assert.deepEqual(await lyrics(), {
    synchronized: false,
    lines: [{ time: null, text: "First line" }, { time: null, text: "" }, { time: null, text: "Second verse" }],
  });

  fs.writeFileSync(lrc, "[ar:Bastille]\n[00:12.50]Verse\n[00:20.00][01:05.25]<00:20.00>Chorus <00:21.00>twice\n");
  assert.deepEqual(await lyrics(), {
    synchronized: true,
    lines: [{ time: 12.5, text: "Verse" }, { time: 20, text: "Chorus twice" }, { time: 65.25, text: "Chorus twice" }],
  });

  fs.writeFileSync(lrc, "[offset:+1500]\n[00:01.00]Verse\n[00:20.00]Chorus\n");
  assert.deepEqual((await lyrics()).lines.map((line) => line.time), [0, 18.5]);

  fs.renameSync(lrc, plain);
  assert.equal((await lyrics()).synchronized, true);
  assert.ok(fs.existsSync(plain) && !fs.existsSync(lrc), "reading leaves the files as they are");
  fs.rmSync(plain);
  assert.equal((await fetch(lyricsUrl.replace(/\d+\/lyrics$/u, "999/lyrics"))).status, 404);
});

test("the stray files page finds the last completed scan that listed them", async () => {
  const latest = () => fetch(url.replace(/stream\/\d+$/, "cleanup/latest"));
  assert.equal((await latest()).status, 404);
  const scan = dbModule.db.prepare("INSERT INTO commands (name, status, payload) VALUES ('RescanFolders', ?, ?)");
  const listed = JSON.stringify({ rootInventory: { cleanupPlanVersion: 1 } });
  const expected = Number(scan.run("completed", listed).lastInsertRowid);
  scan.run("completed", "{}");
  scan.run("started", listed);
  assert.deepEqual(await (await latest()).json(), { inventoryCommandId: expected });
});
