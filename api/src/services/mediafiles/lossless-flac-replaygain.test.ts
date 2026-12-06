import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import * as mm from "music-metadata";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("alac-flac-replaygain");
process.env.MUSIC_PATH = path.join(tempDir, "stereo");
process.env.SPATIAL_PATH = path.join(tempDir, "spatial");
process.env.VIDEO_PATH = path.join(tempDir, "video");
process.env.DOWNLOAD_PATH = path.join(tempDir, "downloads");
fs.mkdirSync(process.env.MUSIC_PATH, { recursive: true });

const { db, dbModule } = await openActiveSchemaDb();
const config = await import("../config/config.js");
const conversion = await import("./lossless-library-conversion.js");
const encoder = await import("./lossless-flac-encoder.js");
const replayGain = await import("./replaygain-backfill.js");
const report = await import("./flac-compression-report.js");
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
// The Docker image ships both; a runner without them skips these tests.
const needsFlac = hasTool("flac") ? {} : { skip: "flac (libFLAC) is not installed" };
const needsRsgain = hasTool("rsgain") ? {} : { skip: "rsgain is not installed" };

before(() => {
  config.updateConfig("metadata", {
    ...config.getConfigSection("metadata"),
    write_audio_tags_policy: "new_files",
    embed_replaygain: true,
  });
  config.updateConfig("quality", { ...config.getConfigSection("quality"), embed_cover: false });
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

function writeMp4Freeform(file: string, tags: Record<string, string>): void {
  execFileSync("python3", ["-c", `
import sys, json
from mutagen.mp4 import MP4, MP4FreeForm
audio = MP4(sys.argv[1])
for key, value in json.loads(sys.argv[2]).items():
    audio["----:com.apple.iTunes:" + key] = [MP4FreeForm(value.encode())]
audio.save()
`, file, JSON.stringify(tags)]);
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

test("a library ALAC file becomes FLAC with the same samples, Discogenius tags and its carried ReplayGain", needsFlac, async () => {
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
  writeMp4Freeform(source, { REPLAYGAIN_TRACK_GAIN: "-6.50 dB", REPLAYGAIN_TRACK_PEAK: "0.500000" });
  const sourcePcm = pcmMd5(source, 24);
  const fileId = seedTrackFile({
    suffix: "alac", filePath: source, codec: "ALAC", editionMbid: "rel-alac", trackMbid: "track-alac",
    recordingMbid: "rec-alac", releaseGroupMbid: "rg-alac", artistMbid: "artist-alac", editionId,
  });

  assert.deepEqual(conversion.listAlacTrackFileIds(0, 10), [fileId]);
  const outcome = await conversion.convertLibraryAlacFile(fileId, meta);

  const target = source.replace(/\.m4a$/, ".flac");
  assert.deepEqual(outcome, { status: "converted", filePath: target });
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
  assert.deepEqual(conversion.listAlacTrackFileIds(0, 10), [], "a converted file is no longer pending");
});

test("lossy AAC in an .m4a is left untouched", async () => {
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

  const outcome = await conversion.convertLibraryAlacFile(fileId, meta);

  assert.equal(outcome.status, "skipped");
  assert.deepEqual(fs.readFileSync(source), before);
  assert.equal(fs.existsSync(source.replace(/\.m4a$/, ".flac")), false);
  assert.equal((db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").get(fileId) as { file_path: string }).file_path, source);
  db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(fileId);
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
  await assert.rejects(conversion.convertLibraryAlacFile(fileId, meta), /different audio/);
  assert.deepEqual(fs.readFileSync(target), foreign);
  assert.equal(fs.existsSync(source), true);

  // A crash after the rename but before the row update leaves our own FLAC.
  const stream = await encoder.probeConvertibleAlac(source);
  const encoded = await encoder.encodeAlacAsFlac(source, stream!);
  fs.renameSync(encoded.temporaryPath, target);
  const outcome = await conversion.convertLibraryAlacFile(fileId, meta);
  assert.equal(outcome.status, "converted");
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readdirSync(path.dirname(target)).filter((name) => name.startsWith(".discogenius-")).length, 0);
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

test("the compression report reads block size and encoder from STREAMINFO", needsFlac, async () => {
  const folder = path.join(process.env.MUSIC_PATH!, "Report");
  const light = path.join(folder, "light.flac");
  tone(light.replace(/\.flac$/, ".wav"), { frequency: 200, volume: 0.5, codec: ["-c:a", "pcm_s16le", "-fflags", "+bitexact"] });
  execFileSync("flac", ["-0", "--silent", "-f", "-o", light, light.replace(/\.flac$/, ".wav")]);
  assert.equal(report.isLightlyCompressed(1152, "reference libFLAC 1.4.3 20230623"), true);
  assert.equal(report.isLightlyCompressed(4096, "reference libFLAC 1.4.3 20230623"), false);
  assert.equal(report.isLightlyCompressed(4096, "reference libFLAC 1.1.4 20070213"), true);

  const result = report.buildFlacCompressionReport(1000);

  assert.equal(result.libraryFlacFiles, (db.prepare("SELECT COUNT(*) AS c FROM TrackFiles WHERE codec IN ('FLAC','flac') AND file_type = 'track'").get() as { c: number }).c);
  assert.equal(result.sampled + result.unreadable, result.libraryFlacFiles);
  assert.ok(result.byVendor["reference libFLAC 1.4.3"] || result.byVendor["reference libFLAC 1.5.0"], JSON.stringify(result.byVendor));
  assert.match(result.summary, /Sampled \d+ of \d+ FLAC files/);
});

test("a staged download repacks ALAC as <stem>.flac and returns the ReplayGain it carried", needsFlac, async () => {
  const staged = path.join(process.env.DOWNLOAD_PATH!, "job-1", "123456.m4a");
  tone(staged, { frequency: 440, volume: 0.5, codec: ["-c:a", "alac", "-sample_fmt", "s16p"] });
  writeMp4Freeform(staged, { REPLAYGAIN_TRACK_GAIN: "+2.10 dB", REPLAYGAIN_ALBUM_GAIN: "+1.40 dB" });
  const pcm = pcmMd5(staged, 16);

  const result = await encoder.repackStagedAlacAsFlac(staged);

  assert.equal(result?.outputPath, path.join(process.env.DOWNLOAD_PATH!, "job-1", "123456.flac"));
  assert.deepEqual(result?.replayGain, { trackGain: 2.1, trackPeak: null, albumGain: 1.4, albumPeak: null });
  assert.equal(fs.existsSync(staged), false);
  assert.equal(pcmMd5(result!.outputPath, 16), pcm);

  const aac = path.join(process.env.DOWNLOAD_PATH!, "job-1", "654321.m4a");
  tone(aac, { frequency: 440, volume: 0.5, codec: ["-c:a", "aac"] });
  assert.equal(await encoder.repackStagedAlacAsFlac(aac), null);
  assert.equal(fs.existsSync(aac), true);
});

test("ALAC conversion needs both its setting and permission to write tags", () => {
  const metadata = config.getConfigSection("metadata");
  const quality = config.getConfigSection("quality");
  try {
    assert.equal(encoder.alacConversionEnabled(), true, "on by default");
    config.updateConfig("metadata", { ...metadata, write_audio_tags_policy: "no" });
    assert.equal(encoder.alacConversionEnabled(), false);
    config.updateConfig("metadata", metadata);
    config.updateConfig("quality", { ...quality, convert_alac_to_flac: false });
    assert.equal(encoder.alacConversionEnabled(), false);
  } finally {
    config.updateConfig("metadata", metadata);
    config.updateConfig("quality", quality);
  }
});
