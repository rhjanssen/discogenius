/** Ogg pages carry a number and the tags of a song with a cover fill dozens of them. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-ogg-tags-"));
process.env.DISCOGENIUS_CONFIG_DIR = path.join(directory, "config");
const { compareEmbeddedAudioCover, embedAudioCover, removeAllTags, writeMetadata } = await import("./audioUtils.js");
const { readMediaMetadata } = await import("./media-metadata.js");
const { AudioTagService } = await import("./audio-tag-service.js");
after(() => fs.rmSync(directory, { recursive: true, force: true }));

function ffmpeg(...args: string[]): string {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf-8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const soundOf = (file: string) => ffmpeg("-i", file, "-map", "0:a:0", "-f", "hash", "-hash", "md5", "-");

function pageNumbers(file: string): number[] {
  const bytes = fs.readFileSync(file);
  const numbers: number[] = [];
  for (let at = 0; at < bytes.length;) {
    assert.equal(bytes.toString("latin1", at, at + 4), "OggS");
    numbers.push(bytes.readUInt32LE(at + 18));
    const segments = bytes[at + 26]!;
    at += 27 + segments + bytes.subarray(at + 27, at + 27 + segments).reduce((total, size) => total + size, 0);
  }
  return numbers;
}

const inOrder = (file: string) => {
  const numbers = pageNumbers(file);
  assert.deepEqual(numbers, numbers.map((_, index) => index));
};

const skip = spawnSync("ffmpeg", ["-version"]).status !== 0;
const cover = path.join(directory, "cover.jpg");

for (const { extension, codec } of [{ extension: ".opus", codec: "libopus" }, { extension: ".ogg", codec: "libvorbis" }]) {
  test(`${extension}: tags beside a large cover stay complete and the pages in order`, { skip }, async () => {
    const file = path.join(directory, `song${extension}`);
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=900x900,noise=alls=40:allf=t", "-frames:v", "1", "-q:v", "2", cover);
    assert.ok(fs.statSync(cover).size > 150_000, "the cover fills more than twelve pages");
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3", "-c:a", codec, file);
    const sound = soundOf(file);

    assert.equal(await embedAudioCover(file, cover), true);
    assert.equal(await writeMetadata(file, { TITLE: "Song", ARTIST: "Bastille", RELEASETYPE: "album;remix", COMMENT: "x".repeat(4_000) }), true);

    inOrder(file);
    const { common, native } = await readMediaMetadata(file, { skipCovers: true, duration: false });
    assert.equal(common.title, "Song");
    assert.deepEqual(native.vorbis.filter((tag) => tag.id === "RELEASETYPE").map((tag) => tag.value), ["album", "remix"]);
    assert.equal((await compareEmbeddedAudioCover(file, cover)).matches, true);
    assert.deepEqual((await AudioTagService.evaluateFileTags(file, [
      { key: "title", label: "Title", ffmpegKey: "TITLE", targetValue: "Song" },
    ])).changes, []);
    assert.equal(soundOf(file), sound);

    assert.equal(await removeAllTags(file), true);
    inOrder(file);
    assert.equal((await readMediaMetadata(file)).common.title, undefined);
    assert.equal((await compareEmbeddedAudioCover(file, cover)).matches, true, "clearing the tags keeps the cover");
    assert.equal(soundOf(file), sound);
  });
}

test("writing tags closes a gap that an earlier version left in the page numbers", { skip }, async () => {
  const file = path.join(directory, "gap.opus");
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3", "-c:a", "libopus", file);
  const renumber = spawnSync("python3", ["-c", [
    "import sys", "from mutagen.ogg import OggPage",
    "handle = open(sys.argv[1], 'r+b')", "serial = OggPage(handle).serial", "OggPage(handle)",
    "OggPage.renumber(handle, serial, 40)",
  ].join("\n"), file], { encoding: "utf-8" });
  assert.equal(renumber.status, 0, renumber.stderr);
  assert.deepEqual(pageNumbers(file).slice(0, 3), [0, 1, 40]);

  assert.equal(await writeMetadata(file, { TITLE: "Song" }), true);
  inOrder(file);
});
