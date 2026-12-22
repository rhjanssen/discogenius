import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { after } from "node:test";
import {
  ByteVector,
  File as TagLibFile,
  Id3v2FrameClassType,
  Id3v2Tag,
  Id3v2UserTextInformationFrame,
  Mpeg4AppleDataBoxFlagType,
  Mpeg4AppleTag,
  ReadStyle,
  StringType,
  TagTypes,
  XiphComment,
} from "node-taglib-sharp";

// The pending tag writes live in the config folder, so sharing it with other
// test files makes theirs look like ours.
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-media-tag-io-"));
process.env.DISCOGENIUS_CONFIG_DIR = configDir;
after(() => fs.rmSync(configDir, { recursive: true, force: true }));
const {
  MULTI_VALUE_TAG_KEYS,
  clearMediaTagsWithTagLib,
  splitReleaseTypeValues,
  writeMediaTagsWithTagLib,
} = await import("./media-tag-io.js");
const {
  clearInPlaceTagCrashHooks,
  crashNextInPlaceTagWrite,
  hasPendingInPlaceTagUndo,
  isInPlaceTagCrash,
  recoverInPlaceTagUndos,
} = await import("./in-place-tag-undo.js");

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;

test("MP4 text verification retains semicolons and multiline comments and lyrics", { skip: !hasFfmpeg }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mp4-text-"));
  try {
    const mediaPath = path.join(tempDir, "sample.m4a");
    generateAudio(mediaPath, ["-c:a", "aac", "-f", "mp4"]);
    const beforeHash = decodedAudioHash(mediaPath);
    const comment = "First observation; second observation.\nA full album review.";
    const lyrics = "First lyric; second lyric\nA final line.";
    const result = await writeMediaTagsWithTagLib(mediaPath, { "©cmt": comment, "©lyr": lyrics, artist: "Artist One; Artist Two" });
    assert.equal(result.success, true, result.error);
    const { parseFile } = await import("music-metadata");
    const metadata = await parseFile(mediaPath);
    assert.equal(metadata.common.comment?.[0]?.text, comment);
    assert.equal(metadata.native.iTunes.find(tag => tag.id === "©lyr")?.value, lyrics);
    assert.equal(decodedAudioHash(mediaPath), beforeHash);
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});

for (const version of [3, 4]) {
  test(`ISRC values follow Picard's ID3v2.${version} representation`, { skip: !hasFfmpeg }, async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-id3-isrc-"));
    try {
      const mediaPath = path.join(tempDir, "sample.mp3");
      generateAudio(mediaPath, ["-c:a", "libmp3lame", "-id3v2_version", String(version)]);
      const beforeHash = decodedAudioHash(mediaPath);
      const result = await writeMediaTagsWithTagLib(mediaPath, { isrc: "USUM70722793; USUM70809583" });
      assert.equal(result.success, true, result.error);
      const { parseFile } = await import("music-metadata");
      const metadata = await parseFile(mediaPath);
      const native = metadata.native[`ID3v2.${version}`].filter(tag => tag.id === "TSRC").map(tag => tag.value);
      assert.deepEqual(native, ["USUM70722793", "USUM70809583"]);
      if (version === 3) {
        // music-metadata also splits v2.3 native TSRC values on '/'. Check the
        // serialized frame so parsing cannot hide an incorrect representation.
        const bytes = fs.readFileSync(mediaPath);
        const joined = "USUM70722793/USUM70809583";
        assert.ok(bytes.includes(Buffer.from(joined, "utf8")) || bytes.includes(Buffer.from(joined, "utf16le")));
      }
      assert.equal(decodedAudioHash(mediaPath), beforeHash);
    } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
  });
}

const formats = [
  { extension: ".aac", codec: ["-c:a", "aac", "-f", "adts"] },
  { extension: ".flac", codec: ["-c:a", "flac"] },
  { extension: ".m4a", codec: ["-c:a", "aac", "-f", "mp4"] },
  { extension: ".mp3", codec: ["-c:a", "libmp3lame"] },
  { extension: ".ogg", codec: ["-c:a", "libvorbis"] },
  { extension: ".opus", codec: ["-c:a", "libopus"] },
] as const;

function generateAudio(filePath: string, codec: readonly string[]): void {
  const generated = spawnSync("ffmpeg", [
    "-hide_banner",
    "-loglevel", "error",
    "-y",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "1",
    ...codec,
    filePath,
  ], { windowsHide: true, encoding: "utf-8" });
  assert.equal(generated.status, 0, generated.stderr);
}

function decodedAudioHash(filePath: string): string {
  const result = spawnSync("ffmpeg", [
    "-hide_banner",
    "-loglevel", "error",
    "-i", filePath,
    "-map", "0:a:0",
    "-f", "hash",
    "-hash", "md5",
    "-",
  ], { windowsHide: true, encoding: "utf-8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function formatTags(extension: string): Record<string, string> {
  if (extension === ".flac" || extension === ".ogg" || extension === ".opus") {
    return {
      TITLE: "Canonical title",
      ARTIST: "Bastille",
      MUSICBRAINZ_TRACKID: "recording-mbid",
      REPLAYGAIN_TRACK_GAIN: "-8.00 dB",
      LYRICS: "A lyric line",
      DISCOGENIUS_CUSTOM: "preserve me",
    };
  }
  if (extension === ".mp3" || extension === ".aac") {
    return {
      title: "Canonical title",
      artist: "Bastille",
      "TXXX:MusicBrainz Track Id": "recording-mbid",
      "TXXX:REPLAYGAIN_TRACK_GAIN": "-8.00 dB",
      "lyrics-eng": "A lyric line",
      "TXXX:DISCOGENIUS_CUSTOM": "preserve me",
    };
  }
  return {
    title: "Canonical title",
    artist: "Bastille",
    "----:com.apple.iTunes:MusicBrainz Track Id": "recording-mbid",
    "----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN": "-8.00 dB",
    "lyrics-eng": "A lyric line",
    "----:com.apple.iTunes:DISCOGENIUS_CUSTOM": "preserve me",
  };
}

function readCustomValue(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  const file = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
  try {
    if (extension === ".flac" || extension === ".ogg" || extension === ".opus") {
      return (file.getTag(TagTypes.Xiph, false) as XiphComment)
        .getFieldFirstValue("DISCOGENIUS_CUSTOM") ?? "";
    }
    if (extension === ".mp3" || extension === ".aac") {
      const tag = file.getTag(TagTypes.Id3v2, false) as Id3v2Tag;
      const frames = tag.getFramesByClassType<Id3v2UserTextInformationFrame>(
        Id3v2FrameClassType.UserTextInformationFrame,
      );
      return Id3v2UserTextInformationFrame.findUserTextInformationFrame(
        frames,
        "DISCOGENIUS_CUSTOM",
        false,
      )?.text?.[0] ?? "";
    }
    return (file.getTag(TagTypes.Apple, false) as Mpeg4AppleTag)
      .getFirstItunesString("com.apple.iTunes", "DISCOGENIUS_CUSTOM") ?? "";
  } finally {
    file.dispose();
  }
}

test("TagLib writes and strips real supported formats without changing decoded audio", {
  skip: !hasFfmpeg,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-taglib-formats-"));
  try {
    for (const format of formats) {
      const filePath = path.join(tempDir, `sample${format.extension}`);
      generateAudio(filePath, format.codec);
      const beforeHash = decodedAudioHash(filePath);

      const write = await writeMediaTagsWithTagLib(filePath, formatTags(format.extension));
      assert.deepEqual(write, { handled: true, success: true, backend: "taglib" });
      assert.equal(decodedAudioHash(filePath), beforeHash, `${format.extension} decoded audio changed`);

      const tagged = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
      try {
        assert.equal(tagged.tag.title, "Canonical title");
        assert.deepEqual(tagged.tag.performers, ["Bastille"]);
        assert.equal(tagged.tag.lyrics, "A lyric line");
      } finally {
        tagged.dispose();
      }
      assert.equal(readCustomValue(filePath), "preserve me");

      const secondWrite = await writeMediaTagsWithTagLib(filePath, { title: "Updated title" });
      assert.equal(secondWrite.success, true);
      assert.equal(readCustomValue(filePath), "preserve me", `${format.extension} custom tag was lost`);
      assert.equal(decodedAudioHash(filePath), beforeHash, `${format.extension} audio changed on second write`);

      const cleared = await clearMediaTagsWithTagLib(filePath);
      assert.equal(cleared.success, true);
      const stripped = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
      try {
        assert.equal(stripped.tag.title || "", "");
        assert.deepEqual(stripped.tag.performers, []);
        assert.equal(stripped.tag.lyrics || "", "");
      } finally {
        stripped.dispose();
      }
      assert.equal(readCustomValue(filePath), "", `${format.extension} custom tag was not stripped`);
      assert.equal(decodedAudioHash(filePath), beforeHash, `${format.extension} audio changed on strip`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("TagLib writes E-AC-3 MP4 metadata without changing encoded audio", {
  skip: !hasFfmpeg,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-taglib-eac3-"));
  const filePath = path.join(tempDir, "spatial-like.m4a");
  const keyedMetadataPath = path.join(tempDir, "keyed-metadata.m4a");
  try {
    const generated = spawnSync("ffmpeg", [
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-f", "lavfi",
      "-i", "anullsrc=channel_layout=5.1:sample_rate=48000",
      "-t", "1",
      "-c:a", "eac3",
      "-b:a", "768k",
      "-f", "mp4",
      filePath,
    ], { windowsHide: true, encoding: "utf-8" });
    assert.equal(generated.status, 0, generated.stderr);
    const beforeHash = decodedAudioHash(filePath);

    const write = await writeMediaTagsWithTagLib(filePath, formatTags(".m4a"));
    assert.deepEqual(write, { handled: true, success: true, backend: "taglib" });
    assert.equal(decodedAudioHash(filePath), beforeHash);
    assert.equal(readCustomValue(filePath), "preserve me");

    const cleared = await clearMediaTagsWithTagLib(filePath);
    assert.equal(cleared.success, true);
    assert.equal(decodedAudioHash(filePath), beforeHash);

    const keyedMetadata = spawnSync("ffmpeg", [
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-f", "lavfi",
      "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "1",
      "-c:a", "aac",
      "-metadata", "MUSICBRAINZ_TRACKID=recording-mbid",
      "-movflags", "use_metadata_tags",
      "-f", "mp4",
      keyedMetadataPath,
    ], { windowsHide: true, encoding: "utf-8" });
    assert.equal(keyedMetadata.status, 0, keyedMetadata.stderr);
    assert.deepEqual(
      await writeMediaTagsWithTagLib(keyedMetadataPath, formatTags(".m4a")),
      { handled: false, success: false },
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("unvalidated QuickTime-family extensions stay on the compatibility backend", async () => {
  assert.deepEqual(
    await writeMediaTagsWithTagLib("sample.m4v", { title: "Canonical title" }),
    { handled: false, success: false },
  );
  assert.deepEqual(
    await clearMediaTagsWithTagLib("sample.mov"),
    { handled: false, success: false },
  );
});

test("a failed TagLib write leaves the original file byte-for-byte intact", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-taglib-atomicity-"));
  const filePath = path.join(tempDir, "invalid.flac");
  const original = Buffer.from("not a FLAC file");
  fs.writeFileSync(filePath, original);
  try {
    const result = await writeMediaTagsWithTagLib(filePath, { TITLE: "Should fail" });
    assert.equal(result.handled, true);
    assert.equal(result.success, false);
    assert.deepEqual(fs.readFileSync(filePath), original);
    assert.deepEqual(
      fs.readdirSync(tempDir).sort(),
      ["invalid.flac"],
      "failed writes must clean working copies and backups",
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("TagLib work files do not exceed the filesystem name limit for long media names", {
  skip: !hasFfmpeg,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-taglib-long-name-"));
  const filePath = path.join(tempDir, `${"long-title-".repeat(20)}video.m4a`);
  try {
    generateAudio(filePath, ["-c:a", "aac", "-f", "mp4"]);
    const beforeHash = decodedAudioHash(filePath);

    assert.deepEqual(
      await writeMediaTagsWithTagLib(filePath, { title: "Long but valid title" }),
      { handled: true, success: true, backend: "taglib" },
    );
    assert.equal(decodedAudioHash(filePath), beforeHash);
    assert.deepEqual(fs.readdirSync(tempDir), [path.basename(filePath)]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("release_type is a multi-value tag and preserves mixtape/street", () => {
  assert.equal(MULTI_VALUE_TAG_KEYS.has("release_type"), true);
  assert.deepEqual(splitReleaseTypeValues("album;remix"), ["album", "remix"]);
  assert.deepEqual(splitReleaseTypeValues("album; compilation"), ["album", "compilation"]);
  assert.deepEqual(
    splitReleaseTypeValues("album;mixtape/street"),
    ["album", "mixtape/street"],
  );
});

for (const format of [
  { extension: ".flac", codec: ["-c:a", "flac"] },
  { extension: ".opus", codec: ["-c:a", "libopus"] },
] as const) {
  test(`${format.extension} writes one RELEASETYPE field per MusicBrainz type`, { skip: !hasFfmpeg }, async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-release-type-"));
    try {
      const filePath = path.join(tempDir, `sample${format.extension}`);
      generateAudio(filePath, format.codec);
      const beforeHash = decodedAudioHash(filePath);
      const result = await writeMediaTagsWithTagLib(filePath, { RELEASETYPE: "album;remix" });
      assert.equal(result.success, true, result.error);
      const file = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
      try {
        const tag = file.getTag(TagTypes.Xiph, false) as XiphComment;
        assert.deepEqual(tag.getField("RELEASETYPE"), ["album", "remix"]);
      } finally {
        file.dispose();
      }
      assert.equal(decodedAudioHash(filePath), beforeHash);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

for (const version of [3, 4]) {
  test(`MusicBrainz Album Type follows Picard's ID3v2.${version} multi-value form`, { skip: !hasFfmpeg }, async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-id3-release-type-"));
    try {
      const mediaPath = path.join(tempDir, "sample.mp3");
      generateAudio(mediaPath, ["-c:a", "libmp3lame", "-id3v2_version", String(version)]);
      const beforeHash = decodedAudioHash(mediaPath);
      const result = await writeMediaTagsWithTagLib(mediaPath, {
        "TXXX:MusicBrainz Album Type": "album;remix",
      });
      assert.equal(result.success, true, result.error);
      const bytes = fs.readFileSync(mediaPath);
      if (version === 4) {
        assert.ok(bytes.includes(Buffer.from("album\0remix", "utf8")));
      } else {
        const joined = "album/remix";
        assert.ok(bytes.includes(Buffer.from(joined, "utf8")) || bytes.includes(Buffer.from(joined, "utf16le")));
        assert.equal(bytes.includes(Buffer.from("album\0remix", "utf8")), false);
      }
      assert.equal(decodedAudioHash(mediaPath), beforeHash);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

test("M4A writes each release type as its own freeform atom and splits a Picard genre list", { skip: !hasFfmpeg }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-m4a-release-type-"));
  try {
    const filePath = path.join(tempDir, "sample.m4a");
    generateAudio(filePath, ["-c:a", "aac", "-f", "mp4"]);
    const beforeHash = decodedAudioHash(filePath);
    const genre = "Drum & Bass / Jungle";
    const result = await writeMediaTagsWithTagLib(filePath, {
      "----:com.apple.iTunes:MusicBrainz Album Type": "album;remix",
      genre,
    });
    assert.equal(result.success, true, result.error);
    const file = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
    try {
      const tag = file.getTag(TagTypes.Apple, false) as Mpeg4AppleTag;
      assert.deepEqual(tag.getItunesStrings("com.apple.iTunes", "MusicBrainz Album Type"), ["album", "remix"]);
      // Picard writes one genre atom per value. "/" is the ID3v2.3 joiner, not part of the name.
      assert.deepEqual(
        tag.getQuickTimeData(
          ByteVector.fromString("\xa9gen", StringType.Latin1),
          Mpeg4AppleDataBoxFlagType.ContainsText,
        ).map((data) => data.toString(StringType.UTF8)),
        genre.split(" / "),
      );
    } finally {
      file.dispose();
    }
    assert.equal(decodedAudioHash(filePath), beforeHash);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("M4A ISRC writes retain the Apple code when it belongs to the complete canonical list", {
  skip: !hasFfmpeg,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-m4a-isrc-"));
  try {
    const filePath = path.join(tempDir, "sample.m4a");
    generateAudio(filePath, ["-c:a", "aac", "-f", "mp4"]);
    const file = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
    try {
      const tag = file.getTag(TagTypes.Apple, true) as Mpeg4AppleTag;
      tag.setItunesStrings("com.apple.iTunes", "ISRC", "USUM70809583");
      file.save();
    } finally { file.dispose(); }
    const beforeHash = decodedAudioHash(filePath);
    assert.equal((await writeMediaTagsWithTagLib(filePath, { isrc: "USUM70722793; USUM70809583" })).success, true);
    const { parseFile } = await import("music-metadata");
    assert.deepEqual((await parseFile(filePath)).common.isrc, ["USUM70722793", "USUM70809583"]);
    assert.equal(decodedAudioHash(filePath), beforeHash);
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});

function topLevelAtoms(buffer: Buffer): Array<{ type: string; offset: number; size: number; headerSize: number }> {
  const atoms: Array<{ type: string; offset: number; size: number; headerSize: number }> = [];
  let position = 0;
  while (position + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(position);
    let headerSize = 8;
    if (size === 1) {
      size = Number(buffer.readBigUInt64BE(position + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = buffer.length - position;
    }
    atoms.push({
      type: buffer.toString("latin1", position + 4, position + 8),
      offset: position,
      size,
      headerSize,
    });
    position += size;
  }
  return atoms;
}

function mdatPayload(filePath: string): { offset: number; payload: Buffer } {
  const buffer = fs.readFileSync(filePath);
  const mdat = topLevelAtoms(buffer).find((atom) => atom.type === "mdat");
  assert.ok(mdat, `${filePath} has no mdat`);
  return {
    offset: mdat.offset,
    payload: Buffer.from(buffer.subarray(mdat.offset + mdat.headerSize, mdat.offset + mdat.size)),
  };
}

/** Grow the free atom that sits in front of mdat and shift chunk offsets by the same amount. */
function expandFreeBeforeMdat(filePath: string, extra: number): void {
  const buffer = fs.readFileSync(filePath);
  const atoms = topLevelAtoms(buffer);
  const mdat = atoms.find((atom) => atom.type === "mdat");
  assert.ok(mdat);
  const free = [...atoms].reverse().find((atom) => (atom.type === "free" || atom.type === "skip") && atom.offset + atom.size <= mdat.offset);
  assert.ok(free, "expected a free atom before mdat");
  const grown = Buffer.alloc(buffer.length + extra);
  const insertAt = free.offset + free.size;
  buffer.copy(grown, 0, 0, insertAt);
  buffer.copy(grown, insertAt + extra, insertAt);
  grown.writeUInt32BE(free.size + extra, free.offset);
  const shifted = walkChunkOffsets(grown, (value) => (value >= BigInt(mdat.offset) ? value + BigInt(extra) : value));
  assert.ok(shifted > 0, "expected chunk offsets to shift");
  fs.writeFileSync(filePath, grown);
}

function walkChunkOffsets(buffer: Buffer, update: (value: bigint) => bigint): number {
  let updates = 0;
  const visit = (start: number, end: number): void => {
    let position = start;
    while (position + 8 <= end) {
      let size = buffer.readUInt32BE(position);
      let headerSize = 8;
      if (size === 1) {
        size = Number(buffer.readBigUInt64BE(position + 8));
        headerSize = 16;
      } else if (size === 0) size = end - position;
      const type = buffer.toString("latin1", position + 4, position + 8);
      const boxEnd = position + size;
      if (type === "stco" || type === "co64") {
        const body = position + headerSize;
        const count = buffer.readUInt32BE(body + 4);
        const width = type === "co64" ? 8 : 4;
        for (let index = 0; index < count; index += 1) {
          const at = body + 8 + index * width;
          const value = type === "co64" ? buffer.readBigUInt64BE(at) : BigInt(buffer.readUInt32BE(at));
          const next = update(value);
          if (next !== value) {
            if (type === "co64") buffer.writeBigUInt64BE(next, at);
            else buffer.writeUInt32BE(Number(next), at);
            updates += 1;
          }
        }
      } else if (["moov", "trak", "mdia", "minf", "stbl", "udta", "edts"].includes(type)) {
        visit(position + headerSize, boxEnd);
      } else if (type === "meta") {
        visit(position + headerSize + 4, boxEnd);
      } else if (type === "stsd") {
        visit(position + headerSize + 8, boxEnd);
      }
      position = boxEnd;
    }
  };
  visit(0, buffer.length);
  return updates;
}

test("MP4 tag-only writes keep mdat bytes and offset when the layout has room", { skip: !hasFfmpeg }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mp4-inplace-"));
  try {
    const mdatFirst = path.join(tempDir, "mdat-first.m4a");
    generateAudio(mdatFirst, ["-c:a", "aac", "-f", "mp4"]);
    await assertMp4AudioStaysPut(mdatFirst);

    const fastStart = path.join(tempDir, "faststart.m4a");
    const generated = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "1", "-c:a", "aac", "-movflags", "+faststart", "-f", "mp4", fastStart,
    ], { windowsHide: true, encoding: "utf-8" });
    assert.equal(generated.status, 0, generated.stderr);
    // The stock 8-byte free cannot absorb TagLib's first-write padding. A free
    // atom large enough to cover that growth must keep mdat at its offset.
    expandFreeBeforeMdat(fastStart, 4096);
    await assertMp4AudioStaysPut(fastStart);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

async function assertMp4AudioStaysPut(filePath: string): Promise<void> {
  const before = mdatPayload(filePath);
  const inode = fs.statSync(filePath).ino;
  const first = await writeMediaTagsWithTagLib(filePath, { title: "In place", artist: "Kept Audio" });
  assert.equal(first.success, true, first.error);
  const after = mdatPayload(filePath);
  assert.equal(after.offset, before.offset, `${path.basename(filePath)} mdat moved`);
  assert.ok(after.payload.equals(before.payload), `${path.basename(filePath)} mdat bytes changed`);
  assert.equal(fs.statSync(filePath).ino, inode, `${path.basename(filePath)} was replaced`);
  const second = await writeMediaTagsWithTagLib(filePath, { title: "Still in place" });
  assert.equal(second.success, true, second.error);
  const rewritten = mdatPayload(filePath);
  assert.equal(rewritten.offset, before.offset, `${path.basename(filePath)} mdat moved on the second write`);
  assert.ok(rewritten.payload.equals(before.payload));
  assert.equal(fs.statSync(filePath).ino, inode);
  const tagged = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
  try {
    assert.equal(tagged.tag.title, "Still in place");
    assert.deepEqual(tagged.tag.performers, ["Kept Audio"]);
  } finally {
    tagged.dispose();
  }
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(".discogenius-")), []);
}

test("TagLib rewrites FLAC/MP3 tags in place when padding fits and keeps audio intact", {
  skip: !hasFfmpeg,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-taglib-inplace-"));
  try {
    for (const format of formats.filter((item) => item.extension === ".flac" || item.extension === ".mp3")) {
      const filePath = path.join(tempDir, `inplace${format.extension}`);
      generateAudio(filePath, format.codec);
      const beforeHash = decodedAudioHash(filePath);
      // First write adds padding (may need the copy path).
      assert.equal((await writeMediaTagsWithTagLib(filePath, formatTags(format.extension))).success, true);
      const inode = fs.statSync(filePath).ino;
      const size = fs.statSync(filePath).size;
      const second = await writeMediaTagsWithTagLib(filePath, { title: "Short" });
      assert.equal(second.success, true);
      assert.equal(fs.statSync(filePath).ino, inode, `${format.extension} was replaced instead of updated in place`);
      assert.equal(fs.statSync(filePath).size, size);
      assert.equal(decodedAudioHash(filePath), beforeHash, `${format.extension} audio changed`);
      const tagged = TagLibFile.createFromPath(filePath, undefined, ReadStyle.None);
      try { assert.equal(tagged.tag.title, "Short"); } finally { tagged.dispose(); }
      assert.deepEqual(fs.readdirSync(tempDir).filter((name) => name.startsWith(".discogenius-")), []);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a killed in-place MP4 tail write restores the original file on startup", { skip: !hasFfmpeg }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mp4-tail-crash-"));
  const filePath = path.join(tempDir, "mdat-first.m4a");
  try {
    generateAudio(filePath, ["-c:a", "aac", "-f", "mp4"]);
    await assertKilledInPlaceWriteRestores(filePath, { title: "Torn moov" });
  } finally {
    clearInPlaceTagCrashHooks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a killed in-place MP4 prefix write restores the original file on startup", { skip: !hasFfmpeg }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mp4-prefix-crash-"));
  const filePath = path.join(tempDir, "faststart.m4a");
  try {
    const generated = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "1", "-c:a", "aac", "-movflags", "+faststart", "-f", "mp4", filePath,
    ], { windowsHide: true, encoding: "utf-8" });
    assert.equal(generated.status, 0, generated.stderr);
    expandFreeBeforeMdat(filePath, 4096);
    await assertKilledInPlaceWriteRestores(filePath, { title: "Torn prefix" });
  } finally {
    clearInPlaceTagCrashHooks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a killed in-place FLAC tag write restores the original file on startup", { skip: !hasFfmpeg }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-flac-crash-"));
  const filePath = path.join(tempDir, "sample.flac");
  try {
    generateAudio(filePath, ["-c:a", "flac"]);
    // The first write adds padding and may replace the file. The second is in place.
    assert.equal((await writeMediaTagsWithTagLib(filePath, formatTags(".flac"))).success, true);
    await assertKilledInPlaceWriteRestores(filePath, { TITLE: "Torn header" });
  } finally {
    clearInPlaceTagCrashHooks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

/** Death after the patched bytes are fsynced and before verify must not leave
 * a torn file or a backup once recovery has run. */
async function assertKilledInPlaceWriteRestores(filePath: string, tags: Record<string, string>): Promise<void> {
  const snapshot = fs.readFileSync(filePath);
  const inode = fs.statSync(filePath).ino;
  crashNextInPlaceTagWrite();
  await assert.rejects(
    () => writeMediaTagsWithTagLib(filePath, tags),
    (error: unknown) => isInPlaceTagCrash(error),
  );
  assert.equal(fs.statSync(filePath).ino, inode, "the killed write replaced the file instead of patching it");
  assert.equal(hasPendingInPlaceTagUndo(), true);
  assert.ok(fs.readdirSync(path.dirname(filePath)).some((name) => name.startsWith(".discogenius-tag-undo-")));
  const torn = fs.readFileSync(filePath);
  assert.ok(!torn.equals(snapshot), "the crash hook ran before any byte changed");
  assert.deepEqual(await recoverInPlaceTagUndos(), []);
  assert.ok(fs.readFileSync(filePath).equals(snapshot), "recovery did not restore the pre-write bytes");
  assert.equal(fs.statSync(filePath).ino, inode);
  assert.equal(hasPendingInPlaceTagUndo(), false);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(".discogenius-")), []);
}
