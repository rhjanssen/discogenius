import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import * as mm from "music-metadata";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("lossless-flac-replaygain");
process.env.MUSIC_PATH = path.join(tempDir, "stereo");
process.env.SPATIAL_PATH = path.join(tempDir, "spatial");
process.env.VIDEO_PATH = path.join(tempDir, "video");
process.env.DOWNLOAD_PATH = path.join(tempDir, "downloads");
fs.mkdirSync(process.env.MUSIC_PATH, { recursive: true });
// A temp folder of its own: a test below looks at what stays behind, and other test files run at the same time.
process.env.TMPDIR = process.env.TEMP = process.env.TMP = path.join(tempDir, "tmp");
fs.mkdirSync(process.env.TMPDIR);

const { db, dbModule } = await openActiveSchemaDb();
const config = await import("../config/config.js");
const conversion = await import("./lossless-library-conversion.js");
const encoder = await import("./lossless-flac-encoder.js");
const { ensurePlayableAudio } = await import("./audio-damage.js");
const replayGain = await import("./replaygain-backfill.js");
const report = await import("./flac-compression-report.js");
const pool = await import("./file-pass-pool.js");
const { carryMediaTags } = await import("./media-tag-io.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const meta = { role: "other" as const, commandId: 0 };

function hasTool(name: string): boolean {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
function hasAlacfix(): boolean {
  return spawnSync(process.env.ALACFIX_PATH || "alacfix").error === undefined;
}
// The Docker image ships both; a runner without them skips these tests.
const needsFlac = hasTool("flac") ? {} : { skip: "flac (libFLAC) is not installed" };
const needsRsgain = hasTool("rsgain") ? {} : { skip: "rsgain is not installed" };

before(() => {
  config.updateConfig("metadata", {
    ...config.getConfigSection("metadata"),
    write_audio_tags_policy: "new_files",
    embed_replaygain: true,
  });
  config.updateConfig("quality", { ...config.getConfigSection("quality"), embed_cover: false, embed_lyrics: true });
});

function ffmpeg(args: string[]): void {
  execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args]);
}

/** Decoded PCM hash, independent of container and codec. */
function pcmMd5(file: string, bits: 16 | 24): string {
  return execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", file, "-map", "0:a:0",
    "-c:a", bits === 24 ? "pcm_s24le" : "pcm_s16le", "-f", "md5", "-"]).toString().trim();
}

function tone(file: string, options: { frequency: number; volume: number; codec: string[] }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", `sine=f=${options.frequency}:d=3:sample_rate=48000`, "-af", `volume=${options.volume}`,
    "-ac", "2", ...options.codec, file]);
}

function writeMp4Freeform(file: string, tags: Record<string, string | string[]>): void {
  execFileSync("python3", ["-c", `
import sys, json
from mutagen.mp4 import MP4, MP4FreeForm
audio = MP4(sys.argv[1])
for key, value in json.loads(sys.argv[2]).items():
    values = value if isinstance(value, list) else [value]
    audio["----:com.apple.iTunes:" + key] = [MP4FreeForm(item.encode()) for item in values]
audio.save()
`, file, JSON.stringify(tags)]);
}

/** Picard freeform atoms Discogenius does not manage, as an Apple/Picard-tagged ALAC carries them. */
const PICARD_FREEFORM: Record<string, string | string[]> = {
  ARTISTS: ["Alac Artist", "Guest Artist"],
  ALBUMARTISTS: ["Alac Artist", "Second Album Artist"],
  LABEL: "Alac Records",
  BARCODE: "0123456789012",
  originaldate: "2001-02-03",
  originalyear: "2001",
  MEDIA: "Digital Media",
  SCRIPT: "Latn",
  LANGUAGE: "eng",
  rating: "80",
  REMIXER: ["Remixer One", "Remixer Two"],
  "MusicBrainz Release Track Id": "release-track-alac",
  "MusicBrainz Album Release Country": "XW",
  "MusicBrainz Album Status": "official",
  "MusicBrainz Album Type": ["album", "live"],
};

/** The same fields under the Vorbis names Picard uses for FLAC. */
const PICARD_AS_VORBIS: Record<string, string[]> = {
  ARTISTS: ["Alac Artist", "Guest Artist"],
  ALBUMARTISTS: ["Alac Artist", "Second Album Artist"],
  LABEL: ["Alac Records"],
  BARCODE: ["0123456789012"],
  ORIGINALDATE: ["2001-02-03"],
  ORIGINALYEAR: ["2001"],
  MEDIA: ["Digital Media"],
  SCRIPT: ["Latn"],
  LANGUAGE: ["eng"],
  RATING: ["80"],
  REMIXER: ["Remixer One", "Remixer Two"],
  MUSICBRAINZ_RELEASETRACKID: ["release-track-alac"],
  RELEASECOUNTRY: ["XW"],
  RELEASESTATUS: ["official"],
  RELEASETYPE: ["album", "live"],
};

/** Fields the retag rewrites from the catalog after the carry. */
const CATALOG_MANAGED = new Set(["ARTISTS", "ALBUMARTISTS", "MUSICBRAINZ_RELEASETRACKID", "RELEASETYPE"]);

async function vorbisFields(file: string): Promise<Map<string, string[]>> {
  const { native } = await mm.parseFile(file, { skipCovers: true });
  const fields = new Map<string, string[]>();
  for (const { id, value } of native.vorbis ?? []) {
    fields.set(id.toUpperCase(), [...(fields.get(id.toUpperCase()) ?? []), String(value)]);
  }
  return fields;
}

/** Embedded lyrics and a PNG picture, the way the Apple and TIDAL downloads carry them. */
function addLyricsAndPicture(file: string, lyrics: string): void {
  const cover = path.join(tempDir, "cover.png");
  if (!fs.existsSync(cover)) ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=32x32:d=1", "-frames:v", "1", cover]);
  const tagged = `${file}.tagged${path.extname(file)}`;
  const isMp4 = path.extname(file) === ".m4a";
  ffmpeg(["-i", file, "-i", cover, "-map", "0:a", "-map", "1:v", "-c:a", "copy", "-c:v", "png",
    "-disposition:v", "attached_pic", ...(isMp4 ? [] : ["-metadata:s:v", "comment=Cover (front)"]),
    "-metadata", `lyrics=${lyrics}`, tagged]);
  fs.renameSync(tagged, file);
}

function embeddedLyrics(common: mm.ICommonTagsResult): string | undefined {
  return common.lyrics?.map((entry) => entry.text).find(Boolean)?.replace(/\r\n?/g, "\n").trim();
}

function seedTrackFile(options: {
  suffix: string;
  filePath: string;
  codec: string;
  editionMbid: string;
  trackMbid: string;
  recordingMbid: string;
  releaseGroupMbid: string;
  artistMbid: string;
  editionId: number;
}): number {
  const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(options.artistMbid) as { id: number }).id;
  const relative = path.relative(process.env.MUSIC_PATH!, options.filePath);
  return Number(db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, file_path, filename, relative_path, library_root, extension, codec,
      file_size, duration, file_type, library_slot, quality, canonical_track_mbid, canonical_recording_mbid,
      canonical_release_mbid, canonical_release_group_mbid, canonical_artist_mbid, expected_path
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 'track', 'stereo', 'LOSSLESS', ?, ?, ?, ?, ?, ?)
  `).run(
    artistId, options.editionId, options.filePath, path.basename(options.filePath), relative, process.env.MUSIC_PATH,
    path.extname(options.filePath).slice(1), options.codec, fs.statSync(options.filePath).size,
    options.trackMbid, options.recordingMbid, options.editionMbid, options.releaseGroupMbid, options.artistMbid,
    options.filePath,
  ).lastInsertRowid);
}

test("a library ALAC file becomes FLAC with the same samples, Discogenius tags, its own lyrics, picture and ReplayGain", needsFlac, async () => {
  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-alac",
    artistName: "Alac Artist",
    releaseGroupMbid: "rg-alac",
    releaseMbid: "rel-alac",
    title: "Alac Album",
    tracks: [{ trackMbid: "track-alac", recordingMbid: "rec-alac", title: "Catalog Title", position: 1 }],
  });
  const source = path.join(process.env.MUSIC_PATH!, "Alac Artist", "Alac Album", "01 - Catalog Title.m4a");
  tone(source, { frequency: 440, volume: 0.5, codec: ["-c:a", "alac", "-sample_fmt", "s32p", "-metadata", "title=Provider Title"] });
  // No .lrc sidecar: the lyrics live only in the file's own tag.
  addLyricsAndPicture(source, "First line\nSecond line");
  writeMp4Freeform(source, {
    REPLAYGAIN_TRACK_GAIN: "-6.50 dB", REPLAYGAIN_TRACK_PEAK: "0.500000", ...PICARD_FREEFORM,
  });
  const sourcePcm = pcmMd5(source, 24);
  const fileId = seedTrackFile({
    suffix: "alac", filePath: source, codec: "ALAC", editionMbid: "rel-alac", trackMbid: "track-alac",
    recordingMbid: "rec-alac", releaseGroupMbid: "rg-alac", artistMbid: "artist-alac", editionId,
  });

  assert.deepEqual([...conversion.pendingLosslessSourceAlbums()], [[fileId]]);
  const outcome = await conversion.convertLibraryLosslessFile(fileId, meta);

  const target = source.replace(/\.m4a$/, ".flac");
  assert.equal(outcome.status, "converted");
  assert.equal(outcome.status === "converted" && outcome.filePath, target);
  assert.equal(fs.existsSync(source), false, "the ALAC is removed");
  assert.equal(pcmMd5(target, 24), sourcePcm, "FLAC decodes to the ALAC's samples");
  const row = db.prepare(`SELECT file_path, relative_path, filename, extension, codec, expected_path,
    replaygain_track_gain, replaygain_track_peak FROM TrackFiles WHERE id = ?`).get(fileId) as Record<string, unknown>;
  assert.equal(row.file_path, target);
  assert.equal(row.relative_path, path.join("Alac Artist", "Alac Album", "01 - Catalog Title.flac"));
  assert.equal(row.filename, "01 - Catalog Title.flac");
  assert.equal(row.extension, "flac");
  assert.equal(row.codec, "FLAC");
  assert.equal(row.expected_path, target);
  assert.equal(row.replaygain_track_gain, -6.5);
  assert.equal(row.replaygain_track_peak, 0.5);

  const { common, format } = await mm.parseFile(target);
  assert.equal(format.container, "FLAC");
  assert.equal(format.bitsPerSample, 24);
  assert.equal(common.title, "Catalog Title", "tags come from Discogenius metadata, not the ALAC");
  assert.equal(common.musicbrainz_recordingid, "rec-alac");
  assert.equal(common.replaygain_track_gain?.dB, -6.5);
  assert.equal(embeddedLyrics(common), "First line\nSecond line", "embedded lyrics survive without a sidecar");
  assert.equal(common.picture?.length, 1, "the embedded picture is carried");
  const vorbis = await vorbisFields(target);
  for (const [field, values] of Object.entries(PICARD_AS_VORBIS)) {
    if (CATALOG_MANAGED.has(field)) continue;
    assert.deepEqual(vorbis.get(field), values, `${field} survives conversion and the retag`);
  }
  assert.deepEqual(vorbis.get("ARTISTS"), ["Alac Artist"], "the retag writes managed fields from the catalog");
  assert.deepEqual(vorbis.get("MUSICBRAINZ_RELEASETRACKID"), ["track-alac"]);
  assert.deepEqual([...conversion.pendingLosslessSourceAlbums()], [], "a converted file is no longer pending");
});

test("the FLAC carries every Picard freeform field, multi-values, lyrics and the picture of an ALAC", needsFlac, async () => {
  const source = path.join(tempDir, "carry", "picard.m4a");
  tone(source, { frequency: 330, volume: 0.5, codec: ["-c:a", "alac", "-sample_fmt", "s16p", "-metadata", "title=Picard Title"] });
  addLyricsAndPicture(source, "Only embedded\nNo sidecar");
  writeMp4Freeform(source, PICARD_FREEFORM);
  const flac = path.join(tempDir, "carry", "picard.flac");
  ffmpeg(["-i", source, "-map", "0:a", "-map_metadata", "-1", "-c:a", "flac", flac]);

  await carryMediaTags(source, flac);

  const vorbis = await vorbisFields(flac);
  for (const [field, values] of Object.entries(PICARD_AS_VORBIS)) {
    assert.deepEqual(vorbis.get(field), values, field);
  }
  assert.deepEqual(vorbis.get("TITLE"), ["Picard Title"]);
  assert.deepEqual(vorbis.get("LYRICS"), ["Only embedded\nNo sidecar"]);
  const { common } = await mm.parseFile(flac);
  assert.equal(common.picture?.length, 1);
});

test("synchronized ID3 lyrics and production credits are carried to FLAC", needsFlac, async () => {
  const source = path.join(tempDir, "carry", "synced.aiff");
  tone(source, { frequency: 330, volume: 0.5, codec: [] });
  execFileSync("python3", ["-c", `
import sys
from mutagen.aiff import AIFF
from mutagen.id3 import USLT, SYLT, TIPL
audio = AIFF(sys.argv[1])
audio.add_tags()
audio.tags.add(USLT(encoding=3, lang="eng", desc="", text="hello\\nworld"))
audio.tags.add(SYLT(encoding=3, lang="eng", format=2, type=1, desc="", text=[("hello", 1000), ("world", 62500)]))
audio.tags.add(TIPL(encoding=3, people=[["producer", "Mark Crew"], ["mix", "Dan Smith"]]))
audio.save()
`, source]);
  const flac = path.join(tempDir, "carry", "synced.flac");
  ffmpeg(["-i", source, "-map_metadata", "-1", "-c:a", "flac", flac]);

  await carryMediaTags(source, flac);

  const carried = await vorbisFields(flac);
  assert.deepEqual(carried.get("LYRICS"), ["[00:01.00]hello\n[01:02.50]world"]);
  assert.deepEqual(carried.get("PRODUCER"), ["Mark Crew"]);
  assert.deepEqual(carried.get("MIXER"), ["Dan Smith"]);
});

test("lossy AAC and a multichannel E-AC-3 (Atmos) stream are left untouched", async () => {
  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-aac", releaseGroupMbid: "rg-aac", releaseMbid: "rel-aac",
    tracks: [{ trackMbid: "track-aac", recordingMbid: "rec-aac", title: "Lossy", position: 1 }],
  });
  const source = path.join(process.env.MUSIC_PATH!, "Aac", "01.m4a");
  tone(source, { frequency: 330, volume: 0.5, codec: ["-c:a", "aac", "-b:a", "128k"] });
  const before = fs.readFileSync(source);
  const fileId = seedTrackFile({
    suffix: "aac", filePath: source, codec: "ALAC", editionMbid: "rel-aac", trackMbid: "track-aac",
    recordingMbid: "rec-aac", releaseGroupMbid: "rg-aac", artistMbid: "artist-aac", editionId,
  });

  const atmos = path.join(process.env.MUSIC_PATH!, "Aac", "02.m4a");
  fs.mkdirSync(path.dirname(atmos), { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", "sine=f=440:d=2:sample_rate=48000", "-af", "pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0",
    "-c:a", "eac3", "-b:a", "384k", "-f", "mp4", atmos]);
  const atmosBefore = fs.readFileSync(atmos);
  const atmosId = seedTrackFile({
    suffix: "eac3", filePath: atmos, codec: "ALAC", editionMbid: "rel-aac", trackMbid: "track-aac",
    recordingMbid: "rec-aac", releaseGroupMbid: "rg-aac", artistMbid: "artist-aac", editionId,
  });

  for (const [id, file, bytes] of [[fileId, source, before], [atmosId, atmos, atmosBefore]] as const) {
    const outcome = await conversion.convertLibraryLosslessFile(id, meta);
    assert.equal(outcome.status, "skipped");
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.existsSync(file.replace(/\.m4a$/, ".flac")), false);
    assert.equal((db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").get(id) as { file_path: string }).file_path, file);
    assert.equal(await encoder.repackStagedLosslessAsFlac(file), null);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  db.prepare("DELETE FROM TrackFiles WHERE id IN (?, ?)").run(fileId, atmosId);
});

test("an earlier FLAC with the same audio is adopted; a different one is never overwritten", needsFlac, async () => {
  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-crash", releaseGroupMbid: "rg-crash", releaseMbid: "rel-crash",
    tracks: [{ trackMbid: "track-crash", recordingMbid: "rec-crash", title: "Crash", position: 1 }],
  });
  const source = path.join(process.env.MUSIC_PATH!, "Crash", "01.m4a");
  tone(source, { frequency: 550, volume: 0.4, codec: ["-c:a", "alac", "-sample_fmt", "s16p"] });
  const target = source.replace(/\.m4a$/, ".flac");
  const fileId = seedTrackFile({
    suffix: "crash", filePath: source, codec: "alac", editionMbid: "rel-crash", trackMbid: "track-crash",
    recordingMbid: "rec-crash", releaseGroupMbid: "rg-crash", artistMbid: "artist-crash", editionId,
  });

  ffmpeg(["-f", "lavfi", "-i", "sine=f=900:d=1:sample_rate=48000", "-ac", "2", "-c:a", "flac", target]);
  const foreign = fs.readFileSync(target);
  await assert.rejects(conversion.convertLibraryLosslessFile(fileId, meta), /different audio/);
  assert.deepEqual(fs.readFileSync(target), foreign);
  assert.equal(fs.existsSync(source), true);

  // A crash after the rename but before the row update leaves our own FLAC.
  const stream = await encoder.probeLosslessSource(source);
  const encoded = await encoder.encodeLosslessAsFlac(source, stream!);
  fs.renameSync(encoded.temporaryPath, target);
  const outcome = await conversion.convertLibraryLosslessFile(fileId, meta);
  assert.equal(outcome.status, "converted");
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readdirSync(path.dirname(target)).filter((name) => name.startsWith(".discogenius-")).length, 0);
});

/** Loud noise as ALAC, with the end marker of some packets overwritten the way Apple serves them. */
function alacWithoutEndMarkers(file: string): { pcm: string; packets: number } {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const noise = `${file}.pcm`;
  fs.writeFileSync(noise, randomBytes(3 * 44_100 * 4));
  ffmpeg(["-f", "s16le", "-ar", "44100", "-ac", "2", "-i", noise, "-c:a", "alac", "-sample_fmt", "s16p", file]);
  fs.rmSync(noise);
  const pcm = pcmMd5(file, 16);
  // Noise does not compress, so a packet holds plain samples and its marker sits right behind them.
  const markerBit = 23 + 4096 * 2 * 16;
  const packets = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_packets", "-show_entries", "packet=pos,size", "-of", "json", file]).toString())
    .packets.filter((packet: { size: string }) => Number(packet.size) === Math.ceil((markerBit + 3) / 8)).slice(0, 5);
  const bytes = fs.readFileSync(file);
  for (const packet of packets) {
    for (const [offset, bit] of [0, 0, 1].entries()) {
      const at = markerBit + offset;
      const mask = 0x80 >> (at % 8);
      const index = Number(packet.pos) + Math.floor(at / 8);
      bytes[index] = bit ? bytes[index] | mask : bytes[index] & ~mask;
    }
  }
  fs.writeFileSync(file, bytes);
  return { pcm, packets: packets.length };
}

test("an ALAC file ffmpeg skips packets of is never stored as a shorter FLAC", needsFlac, async () => {
  const file = path.join(process.env.DOWNLOAD_PATH!, "job-markers", "1.m4a");
  assert.equal(alacWithoutEndMarkers(file).packets, 5);
  const previous = process.env.ALACFIX_PATH;
  process.env.ALACFIX_PATH = path.join(tempDir, "not-installed");
  try {
    await assert.rejects(encoder.repackStagedLosslessAsFlac(file), /decode failed/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["1.m4a"]);
  } finally {
    if (previous === undefined) delete process.env.ALACFIX_PATH; else process.env.ALACFIX_PATH = previous;
  }
});

test("missing ALAC end markers are repaired: every sample reaches the FLAC", hasTool("flac") && hasAlacfix() ? {} : {
  skip: "flac or alacfix is not installed",
}, async () => {
  const file = path.join(process.env.DOWNLOAD_PATH!, "job-markers", "2.m4a");
  const { pcm } = alacWithoutEndMarkers(file);
  assert.notEqual(pcmMd5(file, 16), pcm);
  const checked = path.join(path.dirname(file), "3.m4a");
  fs.copyFileSync(file, checked);

  assert.equal(await ensurePlayableAudio(checked), null);
  assert.equal(pcmMd5(checked, 16), pcm);

  const result = await encoder.repackStagedLosslessAsFlac(file);
  assert.equal(pcmMd5(result!.outputPath, 16), pcm);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(".")), []);
});

test("a FLAC that was cut off between two frames is damaged, whole files of any kind are not", async () => {
  const folder = path.join(process.env.DOWNLOAD_PATH!, "cut-off");
  const whole = path.join(folder, "whole.flac");
  tone(whole, { frequency: 440, volume: 0.5, codec: ["-c:a", "flac"] });
  const frames = execFileSync("ffprobe", ["-v", "error", "-show_entries", "packet=pos", "-of", "csv=p=0", whole]).toString().trim().split(/\s+/);
  const half = path.join(folder, "half.flac");
  fs.writeFileSync(half, fs.readFileSync(whole).subarray(0, Number.parseInt(frames[Math.floor(frames.length / 2)], 10)));
  assert.match(String(await ensurePlayableAudio(half)), /^stops after [12] of 3 seconds$/);

  assert.equal(await ensurePlayableAudio(whole), null);
  for (const [name, codec] of [["whole.m4a", "aac"], ["whole.opus", "libopus"]]) {
    ffmpeg(["-i", whole, "-c:a", codec, path.join(folder, name)]);
    assert.equal(await ensurePlayableAudio(path.join(folder, name)), null, name);
  }
  // A raw AAC file lists no length: it is guessed from the size and the bitrate of the silent start.
  const aac = path.join(folder, "estimated.aac");
  ffmpeg(["-f", "lavfi", "-i", "anullsrc=d=3:r=44100:cl=mono", "-f", "lavfi", "-i", "anoisesrc=d=5:a=0.9:r=44100", "-filter_complex", "[0][1]concat=n=2:v=0:a=1", "-c:a", "aac", aac]);
  const listed = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", aac]).toString());
  assert.ok(listed > 11, `the listed length is an estimate: ${listed}`);
  assert.equal(await ensurePlayableAudio(aac), null);
});

test("an MP3 with stray bytes plays, a text file does not", needsFlac, async () => {
  const mp3 = path.join(process.env.DOWNLOAD_PATH!, "old.mp3");
  ffmpeg(["-f", "lavfi", "-i", "sine=d=3", "-c:a", "libmp3lame", mp3]);
  fs.appendFileSync(mp3, randomBytes(3000));
  assert.equal(await ensurePlayableAudio(mp3), null);
  fs.writeFileSync(mp3, "404: not found");
  assert.notEqual(await ensurePlayableAudio(mp3), null);
});

test("a failed FLAC encoder does not leave the decoder running", {
  skip: process.platform === "win32" ? "shell scripts" : false,
}, async () => {
  const folder = path.join(process.env.MUSIC_PATH!, "Stuck");
  fs.mkdirSync(folder, { recursive: true });
  const source = path.join(folder, "01.m4a");
  fs.writeFileSync(source, "audio");
  const pidFile = path.join(folder, "decoder.pid");
  const decoder = path.join(folder, "ffmpeg");
  fs.writeFileSync(decoder, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
  const encoderBinary = path.join(folder, "flac");
  fs.writeFileSync(encoderBinary, `#!/bin/sh\nwhile [ ! -s "${pidFile}" ]; do sleep 0.05; done\nexit 3\n`, { mode: 0o755 });
  const previous = { ffmpeg: process.env.FFMPEG_PATH, flac: process.env.FLAC_PATH };
  process.env.FFMPEG_PATH = decoder;
  process.env.FLAC_PATH = encoderBinary;
  try {
    await assert.rejects(encoder.encodeLosslessAsFlac(source, {
      codec: "alac", channels: 2, bitsPerSample: 16, sampleRate: 44_100,
    }), /flac encode failed/);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    if (previous.ffmpeg === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous.ffmpeg;
    if (previous.flac === undefined) delete process.env.FLAC_PATH; else process.env.FLAC_PATH = previous.flac;
  }
});

test("ReplayGain backfill measures the whole album and writes only the ReplayGain tags", needsRsgain, async () => {
  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-rg", artistName: "Gain Artist", releaseGroupMbid: "rg-rg", releaseMbid: "rel-rg", title: "Gain Album",
    tracks: [
      { trackMbid: "track-rg-1", recordingMbid: "rec-rg-1", title: "Loud", position: 1 },
      { trackMbid: "track-rg-2", recordingMbid: "rec-rg-2", title: "Quiet", position: 2 },
    ],
  });
  const folder = path.join(process.env.MUSIC_PATH!, "Gain Artist", "Gain Album");
  const loud = path.join(folder, "01.flac");
  const quiet = path.join(folder, "02.flac");
  tone(loud, { frequency: 1000, volume: 0.9, codec: ["-c:a", "flac", "-metadata", "title=Not The Catalog Title"] });
  tone(quiet, { frequency: 1000, volume: 0.1, codec: ["-c:a", "flac"] });
  const ids = [
    seedTrackFile({ suffix: "rg1", filePath: loud, codec: "FLAC", editionMbid: "rel-rg", trackMbid: "track-rg-1",
      recordingMbid: "rec-rg-1", releaseGroupMbid: "rg-rg", artistMbid: "artist-rg", editionId }),
    seedTrackFile({ suffix: "rg2", filePath: quiet, codec: "FLAC", editionMbid: "rel-rg", trackMbid: "track-rg-2",
      recordingMbid: "rec-rg-2", releaseGroupMbid: "rg-rg", artistMbid: "artist-rg", editionId }),
  ];
  const loudPcm = pcmMd5(loud, 16);
  assert.ok(replayGain.countPendingReplayGainAlbums() >= 1);

  const measured = await replayGain.backfillAlbumReplayGain(editionId, meta);

  assert.equal(measured, 2);
  const rows = db.prepare(`SELECT replaygain_track_gain AS trackGain, replaygain_track_peak AS trackPeak,
    replaygain_album_gain AS albumGain, replaygain_album_peak AS albumPeak FROM TrackFiles WHERE id IN (?, ?) ORDER BY id`)
    .all(...ids) as Array<{ trackGain: number; trackPeak: number; albumGain: number; albumPeak: number }>;
  // 0.9 vs 0.1 amplitude is 19.1 dB apart; ReplayGain 2.0 gain = -18 LUFS - loudness.
  assert.ok(Math.abs((rows[1].trackGain - rows[0].trackGain) - 19.08) < 0.1, JSON.stringify(rows));
  assert.ok(Math.abs(rows[0].trackPeak / rows[1].trackPeak - 9) < 0.05, "sample peaks follow the 0.9 / 0.1 amplitudes");
  assert.equal(rows[0].albumGain, rows[1].albumGain);
  assert.equal(rows[0].albumPeak, rows[0].trackPeak, "album peak is the loudest track's peak");
  // EBU R128 pools the album's blocks and gates out those 10 LU below the
  // mean, so the 19 dB quieter track does not pull the album gain up the way
  // an average of track gains would.
  assert.ok(Math.abs(rows[0].albumGain - rows[0].trackGain) < 0.05, JSON.stringify(rows));

  const { common } = await mm.parseFile(loud);
  assert.equal(common.title, "Not The Catalog Title", "the tag policy is not applied to existing files");
  assert.ok(Math.abs((common.replaygain_track_gain?.dB ?? NaN) - rows[0].trackGain) < 0.006);
  assert.ok(Math.abs((common.replaygain_album_gain?.dB ?? NaN) - rows[0].albumGain) < 0.006);
  assert.ok(Math.abs((common.replaygain_album_peak?.ratio ?? NaN) - rows[0].albumPeak) < 0.000001);
  assert.equal(pcmMd5(loud, 16), loudPcm, "audio data is untouched");
  assert.equal(replayGain.nextPendingReplayGainAlbum(0) === editionId, false, "a measured album is no longer pending");
});

test("rsgain output that does not cover every file is rejected", () => {
  const output = "Filename\tLoudness (LUFS)\tGain (dB)\tPeak\n01.flac\t-20.00\t2.00\t0.5\nAlbum\t-20.00\t2.00\t0.5\n";
  assert.throws(() => replayGain.parseRsgainOutput(output, ["/a/01.flac", "/a/02.flac"]), /1 result\(s\) for 2 file\(s\)/);
  assert.deepEqual(replayGain.parseRsgainOutput(output, ["/a/01.flac"]),
    [{ trackGain: 2, trackPeak: 0.5, albumGain: 2, albumPeak: 0.5 }]);
});

test("re-importing the same bytes keeps measured ReplayGain; new bytes at the path clear it", needsRsgain, async () => {
  const { LibraryFilesService, readLibraryFileStat } = await import("./library-files.js");
  const row = db.prepare(`SELECT id, artist_metadata_id, file_path, library_root FROM TrackFiles
    WHERE replaygain_album_gain IS NOT NULL ORDER BY id LIMIT 1`)
    .get() as { id: number; artist_metadata_id: number; file_path: string; library_root: string };
  const reimport = async () => LibraryFilesService.upsertLibraryFile({
    fileStat: await readLibraryFileStat(row.file_path),
    artistId: String(row.artist_metadata_id),
    filePath: row.file_path,
    libraryRoot: row.library_root,
    fileType: "track",
    quality: "LOSSLESS",
    librarySlot: "stereo",
  });
  const gain = () => (db.prepare("SELECT replaygain_track_gain AS gain FROM TrackFiles WHERE id = ?").get(row.id) as { gain: number | null }).gain;

  await reimport();
  assert.notEqual(gain(), null);

  fs.appendFileSync(row.file_path, Buffer.alloc(16));
  await reimport();
  assert.equal(gain(), null);
});

test("the compression report measures the real level-8 saving on a sample", needsFlac, async () => {
  const folder = path.join(process.env.MUSIC_PATH!, "Report");
  const wav = path.join(folder, "light.wav");
  const light = path.join(folder, "light.flac");
  tone(wav, { frequency: 200, volume: 0.5, codec: ["-c:a", "pcm_s16le"] });
  execFileSync("flac", ["-0", "--silent", "-f", "-o", light, wav]);
  fs.rmSync(wav);
  db.prepare(`INSERT INTO TrackFiles (file_path, filename, relative_path, extension, codec, file_size, file_type, library_slot, library_root)
    VALUES (?, 'light.flac', ?, 'flac', 'FLAC', ?, 'track', 'stereo', ?)`)
    .run(light, path.relative(process.env.MUSIC_PATH!, light), fs.statSync(light).size, process.env.MUSIC_PATH);
  const before = fs.readFileSync(light);

  const result = await report.buildFlacCompressionReport({ meta, scratchDir: path.join(tempDir, "report-scratch"), workers: 2 });

  assert.ok(result.sampled >= 1, JSON.stringify(result));
  assert.ok(result.level8Bytes < result.sampleBytes, "level 8 is smaller than level 0");
  assert.match(result.summary, /Re-encoded \d+ of \d+ FLAC files at level 8/);
  assert.deepEqual(fs.readFileSync(light), before, "the report writes nothing to the library");
  assert.equal(fs.existsSync(path.join(tempDir, "report-scratch")), false, "no scratch dir churn is created");
  assert.deepEqual(
    fs.readdirSync(folder).filter((name) => name.startsWith(".discogenius-")),
    [],
    "sibling temp files are cleaned up",
  );
});

test("a staged download repacks ALAC as <stem>.flac and returns the ReplayGain it carried", needsFlac, async () => {
  const staged = path.join(process.env.DOWNLOAD_PATH!, "job-1", "123456.m4a");
  tone(staged, { frequency: 440, volume: 0.5, codec: ["-c:a", "alac", "-sample_fmt", "s16p"] });
  writeMp4Freeform(staged, { REPLAYGAIN_TRACK_GAIN: "+2.10 dB", REPLAYGAIN_ALBUM_GAIN: "+1.40 dB" });
  const pcm = pcmMd5(staged, 16);

  const result = await encoder.repackStagedLosslessAsFlac(staged);

  assert.equal(result?.outputPath, path.join(process.env.DOWNLOAD_PATH!, "job-1", "123456.flac"));
  assert.deepEqual(result?.replayGain, { trackGain: 2.1, trackPeak: null, albumGain: 1.4, albumPeak: null });
  assert.equal(fs.existsSync(staged), false);
  assert.equal(pcmMd5(result!.outputPath, 16), pcm);

  const aac = path.join(process.env.DOWNLOAD_PATH!, "job-1", "654321.m4a");
  tone(aac, { frequency: 440, volume: 0.5, codec: ["-c:a", "aac"] });
  assert.equal(await encoder.repackStagedLosslessAsFlac(aac), null);
  assert.equal(fs.existsSync(aac), true);
});

test("lossless storage follows its setting and migrates convert_alac_to_flac", () => {
  const quality = config.getConfigSection("quality");
  try {
    assert.equal(quality.lossless_storage, "flac", "FLAC by default");
    assert.equal(encoder.losslessStorageEnabled(), true);
    db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('settings.quality', ?)")
      .run(JSON.stringify({ ...quality, lossless_storage: undefined, convert_alac_to_flac: false }));
    assert.equal(config.getConfigSection("quality").lossless_storage, "off", "a 2.29 opt-out is kept");
    assert.equal(encoder.losslessStorageEnabled(), false);
    config.updateConfig("quality", { audio_quality: quality.audio_quality });
    const stored = JSON.parse((db.prepare("SELECT value FROM config WHERE key = 'settings.quality'").get() as { value: string }).value);
    assert.equal(stored.lossless_storage, "off");
    assert.equal("convert_alac_to_flac" in stored, false, "the old key is dropped on write");
  } finally {
    config.updateConfig("quality", quality);
  }
});

function probeFormat(file: string): { codec: string; bits: number; rate: number } {
  const out = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries",
    "stream=codec_name,sample_rate,bits_per_raw_sample", "-of", "json", file]).toString()).streams[0];
  return { codec: out.codec_name, bits: Number(out.bits_per_raw_sample), rate: Number(out.sample_rate) };
}

test("a manually imported WAV (24/96) and AIFF (16/44.1) become FLAC with the same bit depth, rate and samples", needsFlac, async () => {
  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-pcm", releaseGroupMbid: "rg-pcm", releaseMbid: "rel-pcm",
    tracks: [
      { trackMbid: "track-wav", recordingMbid: "rec-wav", title: "Wav", position: 1 },
      { trackMbid: "track-aiff", recordingMbid: "rec-aiff", title: "Aiff", position: 2 },
    ],
  });
  const folder = path.join(process.env.MUSIC_PATH!, "Pcm");
  const wav = path.join(folder, "01.wav");
  const aiff = path.join(folder, "02.aiff");
  fs.mkdirSync(folder, { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", "sine=f=440:d=2:sample_rate=96000", "-ac", "2", "-c:a", "pcm_s24le", wav]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=660:d=2:sample_rate=44100", "-ac", "2", "-c:a", "pcm_s16be", aiff]);
  const expected = new Map([[wav, pcmMd5(wav, 24)], [aiff, pcmMd5(aiff, 16)]]);
  const ids = [
    seedTrackFile({ suffix: "wav", filePath: wav, codec: "PCM", editionMbid: "rel-pcm", trackMbid: "track-wav",
      recordingMbid: "rec-wav", releaseGroupMbid: "rg-pcm", artistMbid: "artist-pcm", editionId }),
    seedTrackFile({ suffix: "aiff", filePath: aiff, codec: "PCM", editionMbid: "rel-pcm", trackMbid: "track-aiff",
      recordingMbid: "rec-aiff", releaseGroupMbid: "rg-pcm", artistMbid: "artist-pcm", editionId }),
  ];

  const converted = await conversion.storeImportedFilesAsFlac(ids, { role: "import", commandId: 0 });

  assert.equal(converted, 2);
  assert.deepEqual(probeFormat(wav.replace(/\.wav$/, ".flac")), { codec: "flac", bits: 24, rate: 96000 });
  assert.deepEqual(probeFormat(aiff.replace(/\.aiff$/, ".flac")), { codec: "flac", bits: 16, rate: 44100 });
  assert.equal(pcmMd5(wav.replace(/\.wav$/, ".flac"), 24), expected.get(wav));
  assert.equal(pcmMd5(aiff.replace(/\.aiff$/, ".flac"), 16), expected.get(aiff));
  assert.equal(fs.existsSync(wav) || fs.existsSync(aiff), false, "the PCM sources are removed");
  const rows = db.prepare("SELECT extension, codec FROM TrackFiles WHERE id IN (?, ?)").all(...ids);
  assert.deepEqual(rows, [{ extension: "flac", codec: "FLAC" }, { extension: "flac", codec: "FLAC" }]);
});

function seedFlac(name: string, level: string, lyrics: string): { id: number; file: string } {
  const folder = path.join(process.env.MUSIC_PATH!, "Recompress");
  const wav = path.join(folder, `${name}.wav`);
  const file = path.join(folder, `${name}.flac`);
  tone(wav, { frequency: 300, volume: 0.6, codec: ["-c:a", "pcm_s16le"] });
  execFileSync("flac", [level, "--silent", "-f", "-o", file, wav]);
  fs.rmSync(wav);
  addLyricsAndPicture(file, lyrics);
  const id = Number(db.prepare(`INSERT INTO TrackFiles (file_path, filename, relative_path, library_root, extension, codec,
    file_size, duration, file_type, library_slot) VALUES (?, ?, ?, ?, 'flac', 'FLAC', ?, 3, 'track', 'stereo')`)
    .run(file, path.basename(file), path.relative(process.env.MUSIC_PATH!, file), process.env.MUSIC_PATH, fs.statSync(file).size)
    .lastInsertRowid);
  return { id, file };
}

test("FLAC recompress: level 8 replaces a light FLAC keeping lyrics and picture; a saving under the threshold is skipped", needsFlac, async () => {
  const quality = config.getConfigSection("quality");
  config.updateConfig("quality", { ...quality, recompress_flac_level8: true, flac_recompress_min_saving_percent: 0.5, flac_recompress_min_saving_kb: 1024 });
  try {
    const light = seedFlac("light", "-0", "Light lyrics");
    const tight = seedFlac("tight", "-8", "Tight lyrics");
    const lightPcm = pcmMd5(light.file, 16);
    const lightSize = fs.statSync(light.file).size;
    const tightBytes = fs.readFileSync(tight.file);

    const recompressed = await conversion.convertLibraryLosslessFile(light.id, meta);
    const skipped = await conversion.convertLibraryLosslessFile(tight.id, meta);

    assert.equal(recompressed.status, "recompressed");
    assert.ok(fs.statSync(light.file).size < lightSize);
    assert.equal(pcmMd5(light.file, 16), lightPcm);
    const { common } = await mm.parseFile(light.file);
    assert.equal(embeddedLyrics(common), "Light lyrics");
    assert.equal(common.picture?.length, 1);
    assert.deepEqual(skipped, { status: "skipped", reason: "level 8 saves less than the threshold" });
    assert.deepEqual(fs.readFileSync(tight.file), tightBytes, "a file under the threshold is not rewritten");
    const checked = db.prepare("SELECT id FROM TrackFiles WHERE id IN (?, ?) AND flac_level8_checked = 1").all(light.id, tight.id);
    assert.equal(checked.length, 2, "both are checked, so a re-run does not encode them again");
    assert.deepEqual([...conversion.pendingUncheckedFlacAlbums()].flat().filter((id) => id === light.id || id === tight.id), []);
  } finally {
    config.updateConfig("quality", quality);
  }
});

test("an encoder that produces different audio leaves the original untouched and cleans its scratch", needsFlac, async () => {
  const quality = config.getConfigSection("quality");
  config.updateConfig("quality", { ...quality, recompress_flac_level8: true });
  const fakeDir = path.join(tempDir, "fake-flac");
  const otherWav = path.join(fakeDir, "other.wav");
  fs.mkdirSync(fakeDir, { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", "sine=f=1234:d=3:sample_rate=48000", "-ac", "2", "-c:a", "pcm_s16le", otherWav]);
  // Reads the real PCM from stdin but encodes a different tone to the -o path.
  const fake = path.join(fakeDir, "flac");
  fs.writeFileSync(fake, `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\ncat >/dev/null\nexec flac -8 --silent -f -o "$out" "${otherWav}"\n`, { mode: 0o755 });
  const previous = process.env.FLAC_PATH;
  process.env.FLAC_PATH = fake;
  const scratchDir = path.join(tempDir, "mismatch-scratch");
  try {
    const victim = seedFlac("victim", "-0", "Victim lyrics");
    const bytes = fs.readFileSync(victim.file);

    await assert.rejects(conversion.convertLibraryLosslessFile(victim.id, meta, { scratchDir }), /verification failed/);

    assert.deepEqual(fs.readFileSync(victim.file), bytes);
    assert.equal(fs.existsSync(scratchDir), false, "no scratch dir churn is created");
    assert.deepEqual(
      fs.readdirSync(path.dirname(victim.file)).filter((name) => name.startsWith(".discogenius-")),
      [],
      "sibling temp files are removed after the failure",
    );
    assert.equal((db.prepare("SELECT flac_level8_checked AS c FROM TrackFiles WHERE id = ?").get(victim.id) as { c: number | null }).c, null);
  } finally {
    if (previous === undefined) delete process.env.FLAC_PATH;
    else process.env.FLAC_PATH = previous;
    config.updateConfig("quality", quality);
  }
});

test("pending lossless files reach the pool one whole album at a time", () => {
  const albums = ["group-a", "group-b"].map((key) => seedCanonicalAlbum(db, {
    artistMbid: `artist-${key}`, artistName: `Artist ${key}`, releaseGroupMbid: `rg-${key}`, releaseMbid: `rel-${key}`,
    title: `Album ${key}`, tracks: [{ trackMbid: `track-${key}`, recordingMbid: `rec-${key}`, position: 1 }],
  }).editionId);
  const insert = (name: string, editionId: number | null) => Number(db.prepare(`
    INSERT INTO TrackFiles (album_edition_id, file_path, filename, relative_path, library_root, extension, codec,
      file_type, library_slot)
    VALUES (?, ?, ?, ?, ?, 'm4a', 'ALAC', 'track', 'stereo')
  `).run(editionId, path.join(tempDir, "grouped", name), name, name, tempDir).lastInsertRowid);
  // Interleaved ids: an id-order pass would hand A and B files to workers alternately.
  const a1 = insert("a1.m4a", albums[0]);
  const b1 = insert("b1.m4a", albums[1]);
  const a2 = insert("a2.m4a", albums[0]);
  const loose = insert("loose.m4a", null);
  const b2 = insert("b2.m4a", albums[1]);
  const mine = new Set([a1, b1, a2, loose, b2]);
  try {
    const groups = [...conversion.pendingLosslessSourceAlbums()].filter((group) => group.some((id) => mine.has(id)));
    assert.deepEqual(groups, [[a1, a2], [b1, b2], [loose]]);
  } finally {
    db.prepare(`DELETE FROM TrackFiles WHERE id IN (${[...mine].join(",")})`).run();
  }
});

test("the worker pool never runs more jobs than its cap and sizes its upper bound from CPUs or manual override", async () => {
  let running = 0;
  let peak = 0;
  const done: number[] = [];
  await pool.runPool(Array.from({ length: 12 }, (_, index) => index), 3, async (item) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    done.push(item);
  });
  assert.equal(peak, 3);
  assert.equal(done.length, 12);
  const previousWorkers = config.getConfigSection("quality").file_pass_workers;
  try {
    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: 0 });
    assert.equal(pool.maxFilePassWorkers(16), 6, "auto cap is min(6, floor(cpus / 2))");
    assert.equal(pool.maxFilePassWorkers(8), 4);
    assert.equal(pool.maxFilePassWorkers(1), 1);
    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: 3 });
    assert.equal(pool.maxFilePassWorkers(), Math.min(3, Math.max(1, os.cpus().length)), "manual override still applies");
  } finally {
    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: previousWorkers });
  }
});

test("lossless and unchecked FLAC count queries use their partial indexes", async () => {
  const { LOSSLESS_SOURCE_PENDING_SQL, FLAC_LEVEL8_PENDING_SQL } = await import("../../database/schema/track-file-byte-facts.js");
  const losslessPlan = db.prepare(
    `EXPLAIN QUERY PLAN SELECT COUNT(*) AS count FROM TrackFiles INDEXED BY idx_track_files_lossless_source WHERE ${LOSSLESS_SOURCE_PENDING_SQL}`,
  ).all() as Array<{ detail: string }>;
  assert.ok(
    losslessPlan.some((row) => row.detail.includes("idx_track_files_lossless_source")),
    `expected idx_track_files_lossless_source in plan: ${JSON.stringify(losslessPlan)}`,
  );

  const flacPlan = db.prepare(
    `EXPLAIN QUERY PLAN SELECT COUNT(*) AS count FROM TrackFiles INDEXED BY idx_track_files_flac_level8_pending WHERE ${FLAC_LEVEL8_PENDING_SQL}`,
  ).all() as Array<{ detail: string }>;
  assert.ok(
    flacPlan.some((row) => row.detail.includes("idx_track_files_flac_level8_pending")),
    `expected idx_track_files_flac_level8_pending in plan: ${JSON.stringify(flacPlan)}`,
  );

  // Verify the exported functions execute cleanly against the partial indexes.
  assert.equal(typeof conversion.countLosslessSourceFiles(), "number");
  assert.equal(typeof conversion.countUncheckedFlacFiles(), "number");
});

test("retagUnderDiskAdmission applies through a caller retagSession with deferred persistence and no repeated credit sync", async (t) => {
  const { TrackArtistCreditSync } = await import("../metadata/track-artist-credit-sync.js");
  const { AudioTagService } = await import("./audio-tag-service.js");
  const { ioPermitIsHeld } = await import("../commands/disk-admission.js");

  const folder = path.join(tempDir, "session-admission");
  fs.mkdirSync(folder, { recursive: true });
  const filePath = path.join(folder, "01.flac");
  const fileId = Number(db.prepare(`
    INSERT INTO TrackFiles (file_path, filename, relative_path, library_root, extension, file_type, library_slot, file_size)
    VALUES (?, '01.flac', '01.flac', ?, 'flac', 'track', 'stereo', 0)
  `).run(filePath, folder).lastInsertRowid);

  let syncCalls = 0;
  let directApplyCalls = 0;
  let sessionApplyCalls = 0;
  let sessionApplyPermitHeld: boolean | null = null;
  let sessionApplyDeferPersistence: boolean | undefined;

  t.mock.method(TrackArtistCreditSync, "syncForTrackFiles", async () => {
    syncCalls += 1;
    assert.equal(ioPermitIsHeld(), false, "credit sync must run outside HDD permit");
    return { supported: true, requested: 0, changed: 0, artistsRepaired: 0 };
  });
  t.mock.method(AudioTagService, "apply", async () => {
    directApplyCalls += 1;
    return { retagged: 1, skipped: 0, missing: 0, errors: [] };
  });

  const session: ReturnType<typeof AudioTagService.createRetagSession> = {
    apply: async (ids, options) => {
      sessionApplyCalls += 1;
      sessionApplyPermitHeld = ioPermitIsHeld();
      sessionApplyDeferPersistence = options?.deferPersistence;
      return {
        retagged: ids.length,
        skipped: 0,
        missing: 0,
        errors: [],
        fileFacts: ids.map((id) => ({
          id,
          size: 4321,
          modifiedAt: "2026-06-01T00:00:00.000Z",
          fingerprint: `session-fp-${id}`,
        })),
      };
    },
    warmAlbumCovers: async () => {},
    flushAlbum: () => {},
    warnings: () => [],
    close: () => {},
  };

  try {
    await conversion.retagUnderDiskAdmission(folder, [fileId], meta, { retagSession: session });
    assert.equal(syncCalls, 0, "the session owner already synced credits");
    assert.equal(directApplyCalls, 0, "retagSession bypasses direct AudioTagService.apply");
    assert.equal(sessionApplyCalls, 1);
    assert.equal(sessionApplyPermitHeld, true);
    assert.equal(sessionApplyDeferPersistence, true);

    const persisted = db.prepare(
      "SELECT file_size, modified_at, managed_tag_fingerprint, verified_at FROM TrackFiles WHERE id = ?",
    ).get(fileId) as { file_size: number; modified_at: string | null; managed_tag_fingerprint: string | null; verified_at: string | null };
    assert.equal(persisted.file_size, 4321);
    assert.equal(persisted.modified_at, "2026-06-01T00:00:00.000Z");
    assert.equal(persisted.managed_tag_fingerprint, `session-fp-${fileId}`);
    assert.ok(persisted.verified_at);

    await conversion.retagUnderDiskAdmission(folder, [fileId], meta);
    assert.equal(syncCalls, 1, "without a session credits sync before the HDD permit");
    assert.equal(directApplyCalls, 1);
    assert.equal(sessionApplyCalls, 1);
  } finally {
    db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(fileId);
  }
});

test("ConvertLossless reuses one album retag session, warms covers and syncs credits once per converted album, skips overhead for skipped albums, and persists tags/fingerprints", needsFlac, async (t) => {
  const { runConvertLossless } = await import("../commands/audio-file-maintenance.js");
  const { AudioTagService } = await import("./audio-tag-service.js");
  const { TrackArtistCreditSync } = await import("../metadata/track-artist-credit-sync.js");
  const { ioPermitIsHeld } = await import("../commands/disk-admission.js");

  const previousQuality = config.getConfigSection("quality");
  const previousMetadata = config.getConfigSection("metadata");
  const previousPath = config.getConfigSection("path");
  config.updateConfig("metadata", { ...previousMetadata, album_cover_name: "cover.jpg", album_cover_resolution: 128 });
  config.updateConfig("quality", { ...previousQuality, lossless_storage: "flac", recompress_flac_level8: false, embed_cover: true, file_pass_workers: 1 });
  config.updateConfig("path", { ...previousPath, minimum_free_space_gb: 0 });

  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-multi-alac",
    artistName: "Multi Artist",
    releaseGroupMbid: "rg-multi-alac",
    releaseMbid: "rel-multi-alac",
    title: "Multi Album",
    tracks: [
      { trackMbid: "track-multi-1", recordingMbid: "rec-multi-1", title: "Track One", position: 1 },
      { trackMbid: "track-multi-2", recordingMbid: "rec-multi-2", title: "Track Two", position: 2 },
      { trackMbid: "track-multi-3", recordingMbid: "rec-multi-3", title: "Track Three", position: 3 },
    ],
  });
  const albumDir = path.join(process.env.MUSIC_PATH!, "Multi Artist", "Multi Album");
  const albumIds = [1, 2, 3].map((position) => {
    const file = path.join(albumDir, `0${position} - Track ${position}.m4a`);
    tone(file, { frequency: 330 + position * 110, volume: 0.4, codec: ["-c:a", "alac", "-sample_fmt", "s16p", "-metadata", "title=Wrong Title"] });
    return seedTrackFile({
      suffix: `multi-${position}`,
      filePath: file,
      codec: "ALAC",
      editionMbid: "rel-multi-alac",
      trackMbid: `track-multi-${position}`,
      recordingMbid: `rec-multi-${position}`,
      releaseGroupMbid: "rg-multi-alac",
      artistMbid: "artist-multi-alac",
      editionId,
    });
  });
  // Write a real folder cover larger than album_cover_resolution so warmAlbumCovers runs jpeg-420-q4-v1 once.
  ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=256x256:d=1", "-frames:v", "1", path.join(albumDir, "cover.jpg")]);

  const { editionId: skippedEditionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-skip-aac",
    artistName: "Skip Artist",
    releaseGroupMbid: "rg-skip-aac",
    releaseMbid: "rel-skip-aac",
    title: "Skip Album",
    tracks: [{ trackMbid: "track-skip-1", recordingMbid: "rec-skip-1", title: "AAC Only", position: 1 }],
  });
  const skippedFile = path.join(process.env.MUSIC_PATH!, "Skip Artist", "Skip Album", "01 - AAC Only.m4a");
  tone(skippedFile, { frequency: 440, volume: 0.4, codec: ["-c:a", "aac", "-b:a", "128k"] });
  const skippedId = seedTrackFile({
    suffix: "skip-aac",
    filePath: skippedFile,
    codec: "ALAC",
    editionMbid: "rel-skip-aac",
    trackMbid: "track-skip-1",
    recordingMbid: "rec-skip-1",
    releaseGroupMbid: "rg-skip-aac",
    artistMbid: "artist-skip-aac",
    editionId: skippedEditionId,
  });

  const syncCalls: number[][] = [];
  const sessions: Array<{
    warmCalls: number[][];
    applyCalls: Array<{ ids: number[]; deferPersistence: boolean | undefined }>;
    closeCalls: number;
  }> = [];

  const originalCreate = AudioTagService.createRetagSession.bind(AudioTagService);
  t.mock.method(TrackArtistCreditSync, "syncForTrackFiles", async (ids: number[]) => {
    assert.equal(ioPermitIsHeld(), false, "credit sync must run outside HDD permit");
    syncCalls.push([...ids]);
    return { supported: true, requested: ids.length, changed: 0, artistsRepaired: 0 };
  });
  t.mock.method(AudioTagService, "createRetagSession", (): ReturnType<typeof AudioTagService.createRetagSession> => {
    const inner = originalCreate();
    const record = { warmCalls: [] as number[][], applyCalls: [] as Array<{ ids: number[]; deferPersistence: boolean | undefined }>, closeCalls: 0 };
    sessions.push(record);
    return {
      apply: (ids, options) => {
        record.applyCalls.push({ ids: [...ids], deferPersistence: options?.deferPersistence });
        return inner.apply(ids, options);
      },
      warmAlbumCovers: async (ids) => {
        assert.equal(ioPermitIsHeld(), false, "warmAlbumCovers must run outside HDD permit");
        record.warmCalls.push([...ids]);
        return inner.warmAlbumCovers(ids);
      },
      flushAlbum: () => inner.flushAlbum(),
      warnings: () => inner.warnings(),
      close: () => {
        record.closeCalls += 1;
        return inner.close();
      },
    };
  });

  const coverTempsBefore = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("discogenius-embedded-cover-")));
  try {
    await runConvertLossless({ id: 0 } as never, {
      updateCommandDescription: () => {},
    } as never);
    const coverTempsAfter = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("discogenius-embedded-cover-") && !coverTempsBefore.has(name));
    assert.deepEqual(coverTempsAfter, [], "album session close() removes temporary cover directories");

    assert.equal(sessions.length, 2, "one retag session per album");
    for (const session of sessions) {
      assert.equal(session.closeCalls, 1, "every album session must close in finally");
    }
    assert.equal(syncCalls.length, 1, "credit sync runs once for the converted album and zero times for the skipped album");
    assert.deepEqual(syncCalls[0], albumIds);

    const convertedSession = sessions.find((s) => s.applyCalls.length > 0);
    const skippedSession = sessions.find((s) => s.applyCalls.length === 0);
    assert.ok(convertedSession, "converted album used a retag session");
    assert.ok(skippedSession, "skipped album paid zero retag work");
    assert.deepEqual(convertedSession.warmCalls, [albumIds], "album covers warmed once with all album file IDs");
    assert.deepEqual(skippedSession.warmCalls, [], "skipped album never warms covers");
    assert.equal(convertedSession.applyCalls.length, 3);
    for (const call of convertedSession.applyCalls) {
      assert.equal(call.deferPersistence, true, "session.apply uses deferPersistence: true");
    }

    const expectedTitles = ["Track One", "Track Two", "Track Three"];
    const expectedRecordings = ["rec-multi-1", "rec-multi-2", "rec-multi-3"];
    for (const [index, id] of albumIds.entries()) {
      const row = db.prepare(`
        SELECT file_path, extension, codec, file_size, modified_at, managed_tag_fingerprint, verified_at
        FROM TrackFiles WHERE id = ?
      `).get(id) as {
        file_path: string;
        extension: string;
        codec: string;
        file_size: number;
        modified_at: string | null;
        managed_tag_fingerprint: string | null;
        verified_at: string | null;
      };
      assert.equal(row.extension, "flac");
      assert.equal(row.codec, "FLAC");
      assert.ok(row.file_size > 0);
      assert.ok(row.modified_at);
      assert.ok(row.managed_tag_fingerprint, `TrackFiles #${id} managed_tag_fingerprint must be persisted`);
      assert.ok(row.verified_at);

      const { common } = await mm.parseFile(row.file_path);
      assert.equal(common.title, expectedTitles[index]);
      assert.equal(common.musicbrainz_recordingid, expectedRecordings[index]);
      assert.equal(common.picture?.length, 1, "embedded cover written from warmed album session");
    }
    assert.equal(fs.existsSync(skippedFile), true, "skipped AAC stays untouched");
  } finally {
    db.prepare(`DELETE FROM TrackFiles WHERE id IN (${[...albumIds, skippedId].join(",")})`).run();
    config.updateConfig("metadata", previousMetadata);
    config.updateConfig("quality", previousQuality);
    config.updateConfig("path", previousPath);
  }
});

test("the library pass stops while the disk has less room than has to stay free", async () => {
  const { runConvertLossless } = await import("../commands/audio-file-maintenance.js");
  const source = path.join(process.env.MUSIC_PATH!, "space.m4a");
  fs.writeFileSync(source, "not read");
  db.prepare(`INSERT INTO TrackFiles (file_path, filename, relative_path, library_root, extension, codec, file_size, file_type, library_slot)
    VALUES (?, 'space.m4a', 'space.m4a', ?, 'm4a', 'ALAC', 8, 'track', 'stereo')`).run(source, process.env.MUSIC_PATH);
  config.updateConfig("quality", { ...config.getConfigSection("quality"), lossless_storage: "flac" });
  config.updateConfig("path", { ...config.getConfigSection("path"), minimum_free_space_gb: 1e9 });
  let description = "";
  await runConvertLossless({ id: 0 } as never, {
    updateCommandDescription: (update: { description?: string }) => { description = update.description ?? description; },
  } as never);
  assert.match(description, /^Stopped, the next run goes on: .* GB free.*Converted 0 file\(s\).*0 failed/);
});

test("unrepairable decode failures mark TrackFiles damaged, keep the file, and leave lossless pending indexes", async () => {
  const { migrateTrackFileByteFacts, LOSSLESS_SOURCE_PENDING_SQL } = await import("../../database/schema/track-file-byte-facts.js");
  assert.equal(conversion.isUnrepairableDecodeError(new Error("ffmpeg alac decode failed (183): Invalid data found when processing input")), true);
  assert.equal(conversion.isUnrepairableDecodeError(new Error("FLAC encode failed (1): No space left on device")), false);
  assert.equal(conversion.isUnrepairableDecodeError(new Error("FLAC encode of track.m4a timed out")), false);

  // Re-running migration upgrades legacy partial indexes that lacked damage_reason IS NULL.
  db.exec("DROP INDEX IF EXISTS idx_track_files_lossless_source");
  db.exec(`CREATE INDEX idx_track_files_lossless_source ON TrackFiles(id) WHERE file_type = 'track' AND library_slot = 'stereo' AND (codec IN ('ALAC', 'alac') OR LOWER(extension) IN ('wav', 'aif', 'aiff', 'wv', 'ape'))`);
  migrateTrackFileByteFacts(db);
  const indexSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_track_files_lossless_source'").pluck().get() ?? "");
  assert.match(indexSql, /damage_reason IS NULL/);

  if (!hasTool("ffmpeg") || !hasTool("flac")) return;
  const corruptPath = path.join(process.env.MUSIC_PATH!, "corrupt-alac.m4a");
  tone(corruptPath, { frequency: 440, volume: 0.2, codec: ["-c:a", "alac"] });
  // Truncate mid-stream so ffprobe still sees ALAC headers while full ffmpeg decode fails.
  const originalBytes = fs.readFileSync(corruptPath);
  fs.writeFileSync(corruptPath, originalBytes.subarray(0, Math.floor(originalBytes.length * 0.4)));
  const fileSize = fs.statSync(corruptPath).size;
  const fileId = Number(db.prepare(`
    INSERT INTO TrackFiles (file_path, filename, relative_path, library_root, extension, codec, file_size, file_type, library_slot)
    VALUES (?, 'corrupt-alac.m4a', 'corrupt-alac.m4a', ?, 'm4a', 'ALAC', ?, 'track', 'stereo')
    RETURNING id
  `).pluck().get(corruptPath, process.env.MUSIC_PATH, fileSize));
  const pendingBefore = Number(db.prepare(`SELECT COUNT(*) FROM TrackFiles WHERE id = ? AND ${LOSSLESS_SOURCE_PENDING_SQL}`).pluck().get(fileId));
  assert.equal(pendingBefore, 1);

  const outcome = await conversion.convertLibraryLosslessFile(fileId, meta);
  assert.equal(outcome.status, "damaged");
  assert.equal(fs.existsSync(corruptPath), true, "damaged file must remain on disk");
  const row = db.prepare("SELECT damage_reason, damaged_at FROM TrackFiles WHERE id = ?").get(fileId) as { damage_reason: string | null; damaged_at: string | null };
  assert.match(String(row.damage_reason || ""), /ffmpeg alac decode failed/i);
  assert.ok(row.damaged_at);
  const pendingAfter = Number(db.prepare(`SELECT COUNT(*) FROM TrackFiles WHERE id = ? AND ${LOSSLESS_SOURCE_PENDING_SQL}`).pluck().get(fileId));
  assert.equal(pendingAfter, 0);
});

test("ConvertLossless running progress line surfaces live savedBytes", async () => {
  const { formatSavedBytes, runConvertLossless } = await import("../commands/audio-file-maintenance.js");
  assert.equal(formatSavedBytes(0), "0 B");
  assert.equal(formatSavedBytes(512), "512 B");
  assert.equal(formatSavedBytes(1_500), "1.5 KB");
  assert.equal(formatSavedBytes(12_400_000_000), "12.4 GB");
  assert.equal(formatSavedBytes(-2_500_000), "-2.5 MB");

  config.updateConfig("quality", { ...config.getConfigSection("quality"), lossless_storage: "flac", recompress_flac_level8: false });
  config.updateConfig("path", { ...config.getConfigSection("path"), minimum_free_space_gb: 1e9 });
  const descriptions: string[] = [];
  await runConvertLossless({ id: 0 } as never, {
    updateCommandDescription: (update: { description?: string }) => {
      if (update.description) descriptions.push(update.description);
    },
  } as never);
  assert.ok(descriptions.length >= 2);
  assert.match(descriptions[0], /^Storing lossless as FLAC level 8 with 1\/\d+ worker\(s\): .*, saved 0 B$/);
});
