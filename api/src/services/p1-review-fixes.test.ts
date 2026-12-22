import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { resetActiveSchemaRows } from "../test-support/active-schema-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-p1-fixes-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const dbModule = await import("../database.js");
const { AppleMusicBackend } = await import("./providers/apple-music/apple-music-backend.js");
const { moveFileNoOverwrite } = await import("./mediafiles/path-utils.js");
const { convertToMp4, resolveFfmpegBinary, resolveFfprobeBinary } = await import("./mediafiles/audioUtils.js");
const { transcodeForQualityProfile } = await import("./mediafiles/quality-profile-transcoder.js");
const { conformExistingTrackFile } = await import("./mediafiles/library-quality-conform.js");
const { writeMediaTagsWithTagLib } = await import("./mediafiles/media-tag-io.js");
const { normalizeComparableText, stringSimilarity } = await import("./mediafiles/import-matching-utils.js");
const { lookupAcoustIdDetailed, generateFingerprint } = await import("./mediafiles/fingerprint.js");
const { listTracks } = await import("./music/track-query-service.js");
const { deleteArtistFromLibrary } = await import("./music/artist-delete-service.js");

const ffmpeg = resolveFfmpegBinary();
const ffprobe = resolveFfprobeBinary();
const ffmpegAvailable = spawnSync(ffmpeg, ["-version"], { windowsHide: true }).status === 0;
const python3Available = spawnSync("python3", ["-c", "import mutagen"], { windowsHide: true }).status === 0;
const mutagenBridge = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "mediafiles",
  "mutagen-cover-bridge.py",
);

before(() => {
  dbModule.initDatabase();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function fakeChild(script: (cp: EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean }) => void) {
  const cp = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => true,
  });
  queueMicrotask(() => script(cp));
  return cp;
}

test("F-01: Apple Music album download rejects when cancelled or non-zero exit even if files finished", async () => {
  const downloadDir = path.join(tempDir, "apple-partial");
  fs.mkdirSync(downloadDir, { recursive: true });
  const controller = new AbortController();

  const abortedBackend = new AppleMusicBackend({
    loadToken: () => ({ developer_token: "d", media_user_token: "u", storefront: "us" }),
    syncToken: () => undefined,
    preflight: async () => undefined,
    spawn: () => fakeChild((cp) => {
      cp.stdout.write("Track 1 of 2: Track One\nDownloaded\n");
      controller.abort();
      cp.emit("close", 0);
    }) as any,
    listMediaFiles: () => new Set<string>(),
    countMediaFiles: () => 1,
    recordUnavailableTrack: async () => undefined,
    database: dbModule.db,
  });

  await assert.rejects(
    abortedBackend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: "album-1",
        downloadPath: downloadDir,
        trackIds: ["t1", "t2"],
      },
      { signal: controller.signal, onProgress: () => {} },
    ),
    { name: "AbortError" },
  );

  const crashedBackend = new AppleMusicBackend({
    loadToken: () => ({ developer_token: "d", media_user_token: "u", storefront: "us" }),
    syncToken: () => undefined,
    preflight: async () => undefined,
    spawn: () => fakeChild((cp) => {
      cp.stdout.write("Track 1 of 2: Track One\nDownloaded\n");
      cp.emit("close", 1);
    }) as any,
    listMediaFiles: () => new Set<string>(),
    countMediaFiles: () => 1,
    recordUnavailableTrack: async () => undefined,
    database: dbModule.db,
  });

  await assert.rejects(
    crashedBackend.download(
      {
        provider: "apple-music",
        entityType: "album",
        providerId: "album-2",
        downloadPath: downloadDir,
        trackIds: ["t1", "t2"],
      },
      { onProgress: () => {} },
    ),
    /exited with code 1/,
  );
});

test("F-07: moveFileNoOverwrite falls back to renameSync on EPERM/EOPNOTSUPP and refuses overwrite", () => {
  const dir = path.join(tempDir, "hardlink-fallback");
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, "src.flac");
  const dst = path.join(dir, "dst.flac");
  fs.writeFileSync(src, "audio-bytes");

  const originalLinkSync = fs.linkSync;
  fs.linkSync = (() => {
    const err = new Error("Operation not supported") as NodeJS.ErrnoException;
    err.code = "EOPNOTSUPP";
    throw err;
  }) as typeof fs.linkSync;

  try {
    moveFileNoOverwrite(src, dst);
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(dst, "utf8"), "audio-bytes");

    const src2 = path.join(dir, "src2.flac");
    fs.writeFileSync(src2, "other-bytes");
    assert.throws(
      () => moveFileNoOverwrite(src2, dst),
      (error: NodeJS.ErrnoException) => error.code === "EEXIST",
    );
    assert.equal(fs.readFileSync(dst, "utf8"), "audio-bytes");
  } finally {
    fs.linkSync = originalLinkSync;
  }
});

test("F-14: convertToMp4 writes atomically, preserves metadata, copies AAC audio, and leaves output intact on failure", {
  skip: !ffmpegAvailable,
}, async () => {
  const dir = path.join(tempDir, "mp4-convert");
  fs.mkdirSync(dir, { recursive: true });
  const input = path.join(dir, "input.mkv");
  const output = path.join(dir, "output.mp4");

  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.3",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3",
    "-c:v", "libx264", "-c:a", "aac",
    "-metadata", "title=FaststartTest",
    input,
  ], { windowsHide: true });

  const ok = await convertToMp4(input, output);
  assert.equal(ok, true);
  assert.ok(fs.existsSync(output));
  const title = execFileSync(ffprobe, [
    "-v", "error", "-show_entries", "format_tags=title", "-of", "csv=p=0", output,
  ], { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(title, "FaststartTest");

  fs.writeFileSync(output, "keep-me");
  const failed = await convertToMp4(path.join(dir, "does-not-exist.mkv"), output);
  assert.equal(failed, false);
  assert.equal(fs.readFileSync(output, "utf8"), "keep-me");
});

test("F-16: transcodeForQualityProfile preserves attached cover art and conformExistingTrackFile clears managed_tag_fingerprint", {
  skip: !ffmpegAvailable,
}, async () => {
  resetActiveSchemaRows(dbModule.db);
  const dir = path.join(tempDir, "transcode-cover");
  fs.mkdirSync(dir, { recursive: true });
  const cover = path.join(dir, "cover.jpg");
  const input = path.join(dir, "input.flac");
  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=red:s=32x32:d=1", "-frames:v", "1", cover,
  ], { windowsHide: true });
  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.3",
    "-i", cover,
    "-map", "0:a:0", "-map", "1:v:0",
    "-c:a", "flac", "-sample_fmt", "s32", "-c:v", "copy", "-disposition:v:0", "attached_pic",
    input,
  ], { windowsHide: true });

  const result = await transcodeForQualityProfile(input, {
    accepted: true,
    transcode: true,
    reason: "test",
    sourceQuality: "hires-lossless",
    importedQuality: "lossless",
    output: { codec: "flac", lossless: true, bitDepth: 16, sampleRate: 44_100 },
  });
  const videoStreams = execFileSync(ffprobe, [
    "-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_type", "-of", "csv=p=0", result.outputPath,
  ], { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(videoStreams, "video", "attached cover art stream must survive quality-profile transcode");

  // Also test conformExistingTrackFile clears managed_tag_fingerprint.
  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('a-conform', 'Conform Artist') RETURNING id").get() as { id: number };
  const fileRow = dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_root, file_path, relative_path, filename, extension,
      file_type, file_class, codec, managed_tag_fingerprint
    ) VALUES (?, ?, ?, ?, ?, 'flac', 'track', 'audio', 'flac', 'stale-fingerprint')
    RETURNING id
  `).get(artist.id, dir, input, "input.flac", "input.flac") as { id: number };

  await conformExistingTrackFile({
    fileId: fileRow.id,
    filePath: input,
    libraryRoot: dir,
    relativePath: "input.flac",
    filename: "input.flac",
    expectedPath: input,
    audioQuality: "high",
    codec: "flac",
    extension: "flac",
  });
  const updated = dbModule.db.prepare("SELECT managed_tag_fingerprint FROM TrackFiles WHERE id = ?").get(fileRow.id) as { managed_tag_fingerprint: string | null };
  assert.equal(updated.managed_tag_fingerprint, null);
});

test("F-21 & F-23: ID3v2.3 MP3 accepts multi-value frames and writes valid TYER/TDAT, 4-digit TORY, and IPLS", {
  skip: !ffmpegAvailable,
}, async () => {
  const dir = path.join(tempDir, "id3v23-tags");
  fs.mkdirSync(dir, { recursive: true });
  const mp3 = path.join(dir, "track.mp3");
  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2",
    "-id3v2_version", "3", "-metadata", "title=Seed",
    mp3,
  ], { windowsHide: true });

  const wrote = await writeMediaTagsWithTagLib(
    mp3,
    {
      TCOM: "Alice; Bob",
      TPUB: "Label A; Label B",
      DATE: "2023-08-15",
      TDOR: "2020-05-01",
      TIPL: "producer\0Carol",
      TMCL: "guitar\0Dave",
    },
    [],
  );
  assert.equal(wrote.success, true, wrote.error);

  const raw = fs.readFileSync(mp3);
  assert.equal(raw[3], 3, "existing ID3v2.3 version is preserved");
  const tagSize = ((raw[6] & 0x7f) << 21) | ((raw[7] & 0x7f) << 14) | ((raw[8] & 0x7f) << 7) | (raw[9] & 0x7f);
  const header = raw.subarray(0, 10 + tagSize);
  const frames = new Map<string, string>();
  for (let i = 10; i + 10 <= header.length;) {
    const id = header.subarray(i, i + 4).toString("latin1");
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = header.readUInt32BE(i + 4);
    const rawBody = header.subarray(i + 10, i + 10 + size);
    const encoding = rawBody[0];
    const body = encoding === 1
      ? rawBody.subarray(1).toString("utf16le").replace(/^\uFEFF/, "")
      : rawBody.subarray(1).toString("latin1");
    frames.set(id, body);
    i += 10 + size;
  }
  assert.equal(frames.has("TMCL"), false, "ID3v2.3 must not contain invalid TMCL frame");
  assert.equal(frames.has("TIPL"), false, "ID3v2.3 must not contain invalid TIPL frame");
  assert.ok(frames.has("IPLS"), "ID3v2.3 must merge TIPL+TMCL into IPLS");
  assert.ok(frames.get("IPLS")?.includes("Carol") && frames.get("IPLS")?.includes("Dave"));
  assert.match(frames.get("TYER") || "", /2023/);
  assert.match(frames.get("TDAT") || "", /1508/, "TDAT must use DDMM order");
  assert.equal((frames.get("TORY") || "").replace(/[^\d]/g, "").length, 4, "TORY must be a 4-digit year");
});

test("F-22: mutagen-cover-bridge splits multi-value tags into separate MP4 atoms and Vorbis comments", {
  skip: !ffmpegAvailable || !python3Available,
}, () => {
  const dir = path.join(tempDir, "mutagen-multi");
  fs.mkdirSync(dir, { recursive: true });
  const m4a = path.join(dir, "track.m4a");
  const flac = path.join(dir, "track.flac");
  const payload = path.join(dir, "tags.json");
  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2",
    "-c:a", "aac", m4a,
  ], { windowsHide: true });
  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2",
    "-c:a", "flac", flac,
  ], { windowsHide: true });

  fs.writeFileSync(payload, JSON.stringify({
    tags: {
      "----:com.apple.iTunes:ARTISTS": "Alice; Bob",
      "----:com.apple.iTunes:LABEL": "Label A; Label B",
      "©wrt": "Composer 1; Composer 2",
      "©gen": "Rock; Indie",
    },
    removeKeys: [],
  }));
  execFileSync("python3", [mutagenBridge, "metadata", m4a, payload], { windowsHide: true });
  const m4aCheck = execFileSync("python3", ["-c", `
import json, sys
from mutagen.mp4 import MP4
t = MP4(sys.argv[1]).tags
print(json.dumps({
  "artists": [b.decode() for b in t.get("----:com.apple.iTunes:ARTISTS", [])],
  "label": [b.decode() for b in t.get("----:com.apple.iTunes:LABEL", [])],
  "wrt": list(t.get("\\xa9wrt", [])),
  "gen": list(t.get("\\xa9gen", [])),
}))
`, m4a], { encoding: "utf8", windowsHide: true });
  assert.deepEqual(JSON.parse(m4aCheck), {
    artists: ["Alice", "Bob"],
    label: ["Label A", "Label B"],
    wrt: ["Composer 1", "Composer 2"],
    gen: ["Rock", "Indie"],
  });

  fs.writeFileSync(payload, JSON.stringify({
    tags: {
      ARTISTS: "Alice; Bob",
      LABEL: "Label A; Label B",
      GENRE: "Rock; Indie",
    },
    removeKeys: [],
  }));
  execFileSync("python3", [mutagenBridge, "metadata", flac, payload], { windowsHide: true });
  const flacCheck = execFileSync("python3", ["-c", `
import json, sys
from mutagen.flac import FLAC
t = FLAC(sys.argv[1])
print(json.dumps({
  "artists": list(t.get("ARTISTS", [])),
  "label": list(t.get("LABEL", [])),
  "genre": list(t.get("GENRE", [])),
}))
`, flac], { encoding: "utf8", windowsHide: true });
  assert.deepEqual(JSON.parse(flacCheck), {
    artists: ["Alice", "Bob"],
    label: ["Label A", "Label B"],
    genre: ["Rock", "Indie"],
  });
});

test("F-37: non-Latin and accented titles normalize properly and empty stringSimilarity returns 0", () => {
  assert.equal(stringSimilarity("", ""), 0);
  assert.equal(normalizeComparableText("Café"), "cafe");
  assert.notEqual(normalizeComparableText("桜"), "");
  assert.notEqual(normalizeComparableText("桜"), normalizeComparableText("東京"));
  assert.equal(stringSimilarity(normalizeComparableText("桜"), normalizeComparableText("東京")), 0);
});

test("F-40: AcoustID retries error code 14, ignores code 5, and fpcalc tolerates exit code 3 and times out", async () => {
  let code14Calls = 0;
  const retried = await lookupAcoustIdDetailed(
    { fingerprint: "fp-14", duration: 180 },
    {
      clientId: "client-id",
      minIntervalMs: 0,
      retryDelaysMs: [0],
      post: async () => {
        code14Calls += 1;
        if (code14Calls === 1) {
          return { status: 200, data: { status: "error", error: { code: 14, message: "rate limited" } } };
        }
        return { status: 200, data: { status: "ok", results: [{ id: "aid-ok", score: 0.9, recordings: [{ id: "rec-ok" }] }] } };
      },
    },
  );
  assert.equal(code14Calls, 2);
  assert.equal(retried.status, "matched");

  let code5Calls = 0;
  const internalErr = await lookupAcoustIdDetailed(
    { fingerprint: "fp-5", duration: 180 },
    {
      clientId: "client-id",
      minIntervalMs: 0,
      retryDelaysMs: [0],
      post: async () => {
        code5Calls += 1;
        return { status: 200, data: { status: "error", error: { code: 5, message: "internal" } } };
      },
    },
  );
  assert.equal(code5Calls, 1, "error code 5 (Internal) must not be treated as rate limit");
  assert.equal(internalErr.status, "service_error");

  const dir = path.join(tempDir, "fpcalc-fake");
  fs.mkdirSync(dir, { recursive: true });
  const prevFpcalc = process.env.FPCALC_PATH;
  try {
    const exit3Script = path.join(dir, "fpcalc-exit3.mjs");
    fs.writeFileSync(exit3Script, "#!/usr/bin/env node\nconsole.log('DURATION=120\\nFINGERPRINT=ABC123');\nprocess.exit(3);\n", { mode: 0o755 });
    process.env.FPCALC_PATH = exit3Script;
    const fp = await generateFingerprint("ignored.flac");
    assert.deepEqual(fp, { duration: 120, fingerprint: "ABC123" });

    const hangScript = path.join(dir, "fpcalc-hang.mjs");
    fs.writeFileSync(hangScript, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o755 });
    process.env.FPCALC_PATH = hangScript;
    await assert.rejects(() => generateFingerprint("ignored.flac", 150), /timed out/);
  } finally {
    if (prevFpcalc === undefined) delete process.env.FPCALC_PATH;
    else process.env.FPCALC_PATH = prevFpcalc;
  }
});

test("F-45: the monitored track list follows every library change at once", async () => {
  resetActiveSchemaRows(dbModule.db);
  const monitoredTotal = () => listTracks({ monitored: true, limit: 10, offset: 0 }).items.length;
  const lib = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('a-45', 'Artist 45') RETURNING id").get() as { id: number };
  dbModule.db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) VALUES (?, ?, 'all')").run(lib.id, artist.id);
  const album = dbModule.db.prepare("INSERT INTO Albums (foreign_album_id, mbid, artist_metadata_id, artist_mbid, title) VALUES ('rg-45', 'rg-45', ?, 'a-45', 'Album 45') RETURNING id").get(artist.id) as { id: number };
  const edition = dbModule.db.prepare("INSERT INTO AlbumEditions (foreign_release_id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count) VALUES ('ed-45', 'ed-45', ?, 'rg-45', ?, 'a-45', 'Edition 45', 1) RETURNING id").get(album.id, artist.id) as { id: number };
  const rec = dbModule.db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title, length_ms, is_video) VALUES ('rec-45', 'a-45', 'Song 45', 180000, 0) RETURNING id").get() as { id: number };
  dbModule.db.prepare("INSERT INTO Tracks (album_edition_id, mbid, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES (?, 'trk-45', 'ed-45', ?, 'rec-45', 1, 1, 'Song 45')").run(edition.id, rec.id);

  dbModule.db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(lib.id, album.id);
  dbModule.db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, decision, curation_version) VALUES (?, ?, 'auto', 'curation', 1)").run(lib.id, edition.id);
  assert.equal(monitoredTotal(), 1);

  dbModule.db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(lib.id);
  assert.equal(monitoredTotal(), 0, "a disabled library has no tracks");
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE id = ?").run(lib.id);
  assert.equal(monitoredTotal(), 1);

  dbModule.db.prepare("INSERT INTO Tracks (album_edition_id, mbid, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES (?, 'trk-45b', 'ed-45', ?, 'rec-45', 1, 2, 'Song 45 again')").run(edition.id, rec.id);
  assert.equal(monitoredTotal(), 2, "a catalogue refresh adds its new track");
  dbModule.db.prepare("DELETE FROM Tracks WHERE mbid = 'trk-45b'").run();
  assert.equal(monitoredTotal(), 1);

  dbModule.db.prepare("INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, title) VALUES ('trk-45c', 'ed-45', 'rec-45', 1, 3, 'Song 45 by mbid')").run();
  assert.equal(monitoredTotal(), 2, "a track that names its edition by MBID counts too");
  dbModule.db.prepare("DELETE FROM Tracks WHERE mbid = 'trk-45c'").run();

  dbModule.db.prepare("INSERT INTO Albums (foreign_album_id, mbid, artist_metadata_id, artist_mbid, title) VALUES ('rg-45-other', 'rg-45-other', ?, 'a-45', 'Other 45')").run(artist.id);
  const moveEdition = dbModule.db.prepare("UPDATE AlbumEditions SET release_group_mbid = ? WHERE id = ?");
  moveEdition.run("rg-45-other", edition.id);
  assert.equal(monitoredTotal(), 0, "an edition moved to an album outside the library leaves");
  moveEdition.run("rg-45", edition.id);
  assert.equal(monitoredTotal(), 1);

  dbModule.db.prepare("DELETE FROM LibraryEditions WHERE edition_id = ?").run(edition.id);
  assert.equal(monitoredTotal(), 0);
  dbModule.db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, decision, curation_version) VALUES (?, ?, 'auto', 'curation', 1)").run(lib.id, edition.id);
  assert.equal(monitoredTotal(), 1);
  dbModule.db.prepare("DELETE FROM LibraryAlbums WHERE release_group_id = ?").run(album.id);
  assert.equal(monitoredTotal(), 0);
});

test("F-47: deleteArtistFromLibrary with deleteFiles succeeds using ArtistMetadata integer PK", async () => {
  resetActiveSchemaRows(dbModule.db);
  const lib = dbModule.db.prepare("SELECT id, root_path FROM Libraries WHERE name = 'Stereo'").get() as { id: number; root_path: string };
  const dir = path.join(lib.root_path, "Delete Me");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "song.flac");
  fs.writeFileSync(file, "bytes");

  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('11111111-2222-4333-8444-555555555555', 'Delete Me') RETURNING id, mbid").get() as { id: number; mbid: string };
  dbModule.db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) VALUES (?, ?, 'all')").run(lib.id, artist.id);
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      library_id, artist_metadata_id, library_root, file_path, relative_path, filename, extension, file_type, file_class
    ) VALUES (?, ?, ?, ?, 'Delete Me/song.flac', 'song.flac', 'flac', 'track', 'audio')
  `).run(lib.id, artist.id, lib.root_path, file);

  const result = await deleteArtistFromLibrary(artist.mbid, { deleteFiles: true });
  assert.equal(result.deletedFiles, 1);
  assert.equal(fs.existsSync(file), false);
});

test("F-15: lossy TrackFiles.bitrate in bps satisfies isSameMeasuredDelivery in withVerifiedAcquisitionFiles", {
  skip: !ffmpegAvailable,
}, async () => {
  resetActiveSchemaRows(dbModule.db);
  const { withVerifiedAcquisitionFiles } = await import("./music/acquisition-file-verification.js");
  const { parseAudioFile } = await import("./mediafiles/audioUtils.js");

  const lib = dbModule.db.prepare("SELECT id, root_path FROM Libraries WHERE name = 'Stereo'").get() as { id: number; root_path: string };
  const profile = dbModule.db.prepare(`
    INSERT INTO quality_profiles (name, allowed_source_formats, preference_order, cutoff, continue_upgrades, fallback_policy, output_format, transcode_policy)
    VALUES ('Lossy High', '["lossy"]', '["lossy"]', 'lossy', 1, 'best_allowed', '{"codec":"preserve","lossless":false}', 'preserve')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare("UPDATE Libraries SET quality_profile_id = ?, enabled = 1 WHERE id = ?").run(profile.id, lib.id);

  const dir = path.join(lib.root_path, "Lossy Artist");
  fs.mkdirSync(dir, { recursive: true });
  const m4a = path.join(dir, "track.m4a");
  execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-c:a", "aac", "-b:a", "128k", m4a,
  ], { windowsHide: true });
  const metrics = await parseAudioFile(m4a);
  const stat = fs.statSync(m4a);

  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('a-15', 'Lossy Artist') RETURNING id").get() as { id: number };
  const album = dbModule.db.prepare("INSERT INTO Albums (foreign_album_id, mbid, artist_metadata_id, artist_mbid, title) VALUES ('rg-15', 'rg-15', ?, 'a-15', 'Album 15') RETURNING id").get(artist.id) as { id: number };
  const edition = dbModule.db.prepare("INSERT INTO AlbumEditions (foreign_release_id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count) VALUES ('ed-15', 'ed-15', ?, 'rg-15', ?, 'a-15', 'Ed 15', 1) RETURNING id").get(album.id, artist.id) as { id: number };
  const rec = dbModule.db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title, length_ms, is_video) VALUES ('rec-15', 'a-15', 'Song 15', 1000, 0) RETURNING id").get() as { id: number };
  const track = dbModule.db.prepare("INSERT INTO Tracks (album_edition_id, mbid, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms) VALUES (?, 'trk-15', 'ed-15', ?, 'rec-15', 1, 1, 'Song 15', 1000) RETURNING id").get(edition.id, rec.id) as { id: number };
  const pEd = dbModule.db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('tidal', 'release', 'p-ed-15', 'Ed 15') RETURNING id").get() as { id: number };
  const pTrk = dbModule.db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('tidal', 'track', 'p-trk-15', 'Song 15') RETURNING id").get() as { id: number };
  const mem = dbModule.db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, 1) RETURNING id").get(pEd.id, pTrk.id) as { id: number };
  const variant = dbModule.db.prepare("INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, codec, bitrate) VALUES (?, 'aac-320', 'lossy', 'aac', 320) RETURNING id").get(pTrk.id) as { id: number };
  const match = dbModule.db.prepare("INSERT INTO ProviderTrackMatches (provider_track_item_id, provider_edition_member_id, recording_id, track_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, ?, ?, 'accepted', 'automatic', 1, 'exact', 5) RETURNING id").get(pTrk.id, mem.id, rec.id, track.id) as { id: number };
  const edMatch = dbModule.db.prepare("INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'exact', 5) RETURNING id").get(pEd.id, edition.id) as { id: number };
  const plan = dbModule.db.prepare("INSERT INTO AcquisitionPlans (library_id, edition_id, provider, composition, download_mode, state, plan_key, rank, coverage, target_track_count, quality_tier, planner_version, policy_hash, computed_at, updated_at) VALUES (?, ?, 'tidal', 'single_source', 'album', 'current', 'plan-15', 1, 1, 1, 'lossy', 1, 'hash-15', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING id").get(lib.id, edition.id) as { id: number };
  const source = dbModule.db.prepare("INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order) VALUES (?, ?, 'primary', 0) RETURNING id").get(plan.id, edMatch.id) as { id: number };
  dbModule.db.prepare("INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id, source_quality_snapshot) VALUES (?, ?, ?, ?, ?, '{\"quality\":\"lossy\"}')").run(plan.id, track.id, source.id, match.id, variant.id);

  // TrackFiles.bitrate is stored in bps (same as parseAudioFile/organizer/library-quality-conform).
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      library_id, album_edition_id, track_id, recording_id, artist_metadata_id, library_root,
      file_path, relative_path, filename, extension, file_type, file_class, file_size,
      provider_item_id, source_audio_variant_id, provider, provider_entity_type, provider_id,
      codec, bitrate, channels
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Lossy Artist/track.m4a', 'track.m4a', 'm4a', 'track', 'audio', ?, ?, ?, 'tidal', 'track', 'p-trk-15', ?, ?, ?)
  `).run(lib.id, edition.id, track.id, rec.id, artist.id, lib.root_path, m4a, stat.size, pTrk.id, variant.id, metrics.codec ?? "aac", metrics.bitrate ?? 128_000, metrics.channels ?? 2);

  await withVerifiedAcquisitionFiles(dbModule.db, plan.id, [], async (verified) => {
    assert.deepEqual([...verified], [track.id], "same measured lossy delivery stored in bps must verify cleanly against 320 kbps estimate");
  });
});
