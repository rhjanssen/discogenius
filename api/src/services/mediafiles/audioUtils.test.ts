import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomFillSync } from "node:crypto";
import { PNG } from "pngjs";
import test from "node:test";

import { OGG_EXTENSIONS } from "./media-metadata.js";
import { UpgradableSpecification } from "../config/upgradable-specification.js";
import {
    buildMetadataWriteArgs,
    deriveQuality,
    deriveVideoQuality,
    embedAudioCover,
    embedVideoThumbnail,
    compareEmbeddedAudioCover,
    prepareEmbeddedAudioCover,
    EMBEDDED_AUDIO_COVER_MAX_BYTES,
    EMBEDDED_AUDIO_COVER_PROFILE,
    readImageDimensionsFromBuffer,
    getMetadataRewriteContainerArgs,
    getVideoThumbnailProbeArgs,
    hasEmbeddedVideoThumbnail,
    mergeProbedAudioMetrics,
    parseAudioFile,
    requiresBrowserCompatibleAudioStream,
    shouldProbeAudioMetrics,
    writeMetadata,
    writeMetadataWithCover,
} from "./audioUtils.js";

test("MP4 audio metrics prefer ffprobe over implausible music-metadata values", () => {
    const merged = mergeProbedAudioMetrics(
        { codec: "ALAC", sampleRate: 1, bitDepth: 16, channels: 2 },
        { codec: "alac", sampleRate: 96_000, bitDepth: 24, channels: 2 },
    );

    assert.equal(shouldProbeAudioMetrics("album/track.m4a", { sampleRate: 1, channels: 2 }), true);
    assert.equal(shouldProbeAudioMetrics("album/track.m4a", { sampleRate: 48000, channels: 2, duration: 1 }), true);
    // Apple Music hi-res ALAC as music-metadata reports it.
    assert.equal(shouldProbeAudioMetrics("album/track.m4a", { codec: "ALAC", sampleRate: 1, channels: 2, duration: 121 }), true);
    assert.equal(shouldProbeAudioMetrics("album/track.m4a", { codec: "ALAC", sampleRate: 44_100, channels: 2, duration: 121 }), true);
    assert.equal(merged.sampleRate, 96_000);
    assert.equal(merged.bitDepth, 24);
});

test("deriveVideoQuality treats ultrawide near-4K masters as UHD", () => {
    assert.equal(deriveVideoQuality({ width: 3832, height: 1592 }), "UHD");
    assert.equal(deriveVideoQuality({ width: 1920, height: 1080 }), "FHD");
    assert.equal(deriveVideoQuality({ width: 1280, height: 720 }), "HD");
    assert.equal(deriveVideoQuality({ width: 640, height: 360 }), "SD");
});

test("requiresBrowserCompatibleAudioStream flags spatial tracks for browser-safe transcoding", () => {
    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "DOLBY_ATMOS",
        codec: "eac3",
        extension: ".m4a",
    }), true);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "LOSSLESS",
        codec: "ac-4",
        extension: ".m4a",
    }), true);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "LOSSLESS",
        codec: "EC-3",
        extension: ".m4a",
    }), true);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "LOSSLESS",
        codec: "E-AC-3 JOC",
        extension: ".m4a",
    }), true);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "LOSSLESS",
        codec: "AC 4",
        extension: ".m4a",
    }), true);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "HIGH",
        codec: "aac",
        extension: ".m4a",
    }), false);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "LOSSLESS",
        codec: "flac",
        extension: ".flac",
    }), false);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "HI_RES_LOSSLESS",
        codec: "flac",
        extension: ".flac",
    }), false);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "track",
        quality: "LOSSLESS",
        codec: "alac",
        extension: ".m4a",
    }), false);

    assert.equal(requiresBrowserCompatibleAudioStream({
        fileType: "video",
        quality: "DOLBY_ATMOS",
        codec: "eac3",
        extension: ".mp4",
    }), false);
});

test("getMetadataRewriteContainerArgs uses MP4 metadata mode for MP4-family files", () => {
    assert.deepEqual(getMetadataRewriteContainerArgs("/music/track.flac"), []);
    assert.deepEqual(getMetadataRewriteContainerArgs("/music/track.m4a"), ["-movflags", "use_metadata_tags", "-f", "mp4"]);
    assert.deepEqual(getMetadataRewriteContainerArgs("/videos/video.mp4"), ["-movflags", "use_metadata_tags", "-f", "mp4"]);
});

test("metadata rewrites preserve all streams, including attached video thumbnails", () => {
    const args = buildMetadataWriteArgs(
        "/videos/video.mp4",
        { title: "Canonical title" },
        [],
        "/videos/video.tmp.mp4",
    );
    const mapIndex = args.indexOf("-map");
    assert.notEqual(mapIndex, -1);
    assert.equal(args[mapIndex + 1], "0");
});

test("video thumbnail probing requests the attached_pic disposition", () => {
    assert.deepEqual(getVideoThumbnailProbeArgs("/videos/video.mp4"), [
        "-v", "error",
        "-select_streams", "v",
        "-show_entries", "stream_disposition=attached_pic",
        "-of", "json",
        "/videos/video.mp4",
    ]);
});

test("an embedded MP4 thumbnail survives the post-import metadata rewrite", {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0
        || spawnSync("python", ["-c", "import mutagen"], { windowsHide: true }).status !== 0,
}, async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-video-thumbnail-"));
    const videoPath = path.join(tempDir, "sample.mp4");
    const thumbnailPath = path.join(tempDir, "thumbnail.jpg");

    try {
        const video = spawnSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
            "-t", "1", "-c:v", "mpeg4", "-q:v", "5", "-c:a", "aac", "-shortest",
            videoPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(video.status, 0, video.stderr);

        const thumbnail = spawnSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=red:s=600x600",
            "-frames:v", "1", thumbnailPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(thumbnail.status, 0, thumbnail.stderr);

        assert.equal(await writeMetadata(videoPath, {
            "----:com.apple.iTunes:MusicBrainz Album Id": "tagged-before-the-thumbnail",
        }), true);
        assert.equal(await embedVideoThumbnail(videoPath, thumbnailPath), true);
        assert.equal(await hasEmbeddedVideoThumbnail(videoPath), true);
        assert.equal(await writeMetadata(videoPath, {
            title: "Thumbnail round-trip",
            track: "2/9",
            disc: "1/2",
            "----:com.apple.iTunes:MusicBrainz Track Id": "video-recording-mbid",
            "----:com.apple.iTunes:PROVIDER": "apple-music",
        }), true);
        const afterProbe = spawnSync("ffprobe", [
            "-v", "error", "-show_entries", "stream=index,codec_name,codec_type:stream_disposition=attached_pic",
            "-of", "json", videoPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(await hasEmbeddedVideoThumbnail(videoPath), true, afterProbe.stdout || afterProbe.stderr);
        const tagProbe = spawnSync("python", [
            "-c",
            "from mutagen.mp4 import MP4; import sys; t=MP4(sys.argv[1]).tags; print(t['----:com.apple.iTunes:MusicBrainz Track Id'][0].decode()); print(t['----:com.apple.iTunes:PROVIDER'][0].decode()); print(t['trkn'][0]); print(t['disk'][0]); print(t['----:com.apple.iTunes:MusicBrainz Album Id'][0].decode())",
            videoPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(tagProbe.status, 0, tagProbe.stderr);
        assert.deepEqual(tagProbe.stdout.trim().split(/\r?\n/), [
            "video-recording-mbid",
            "apple-music",
            "(2, 9)",
            "(1, 2)",
            "tagged-before-the-thumbnail",
        ]);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("the Mutagen cover fallback keeps the ID3 version of an MP3", {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0
        || spawnSync("python", ["-c", "import mutagen"], { windowsHide: true }).status !== 0,
}, () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-id3-version-"));
    const cover = path.join(folder, "cover.jpg");
    try {
        const picture = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", cover]);
        assert.equal(picture.status, 0, String(picture.stderr));
        for (const version of [3, 4]) {
            const audio = path.join(folder, `v2${version}.mp3`);
            const encoded = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=d=1", "-metadata", "title=x",
                "-id3v2_version", String(version), audio]);
            assert.equal(encoded.status, 0, String(encoded.stderr));
            const written = spawnSync("python", [path.resolve("src/services/mediafiles/mutagen-cover-bridge.py"), "cover", audio, cover]);
            assert.equal(written.status, 0, String(written.stderr));
            assert.equal(fs.readFileSync(audio)[3], version);
        }
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
});

test("audio cover replacement preserves M4A MusicBrainz metadata", {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0
        || spawnSync("python", ["-c", "import mutagen"], { windowsHide: true }).status !== 0,
}, async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-audio-cover-"));
    const audioPath = path.join(tempDir, "sample.m4a");
    const coverPath = path.join(tempDir, "cover.jpg");

    try {
        const audio = spawnSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
            "-t", "1", "-c:a", "aac",
            "-metadata", "MUSICBRAINZ_TRACKID=recording-mbid",
            "-movflags", "use_metadata_tags", "-f", "mp4", audioPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(audio.status, 0, audio.stderr);
        const cover = spawnSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=green:s=600x600",
            "-frames:v", "1", coverPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(cover.status, 0, cover.stderr);

        assert.equal(await embedAudioCover(audioPath, coverPath), true);
        const probe = spawnSync("ffprobe", [
            "-v", "error",
            "-show_entries", "stream=codec_type:stream_disposition=attached_pic",
            "-show_entries", "format_tags=MUSICBRAINZ_TRACKID",
            "-of", "json", audioPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(probe.status, 0, probe.stderr);
        const data = JSON.parse(probe.stdout);
        assert.equal(data.format?.tags?.MUSICBRAINZ_TRACKID, "recording-mbid");
        assert.equal(data.streams?.some((stream: any) => stream?.disposition?.attached_pic === 1), true);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("replacing a multi-page Opus cover verifies the complete stored picture", {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0
        || spawnSync("python", ["-c", "import mutagen"], { windowsHide: true }).status !== 0,
}, async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-opus-cover-"));
    const audioPath = path.join(tempDir, "sample.opus");
    const oldCover = path.join(tempDir, "old.jpg");
    const newCover = path.join(tempDir, "new.jpg");
    try {
        const audio = spawnSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
            "-t", "1", "-c:a", "libopus", audioPath,
        ], { windowsHide: true, encoding: "utf-8" });
        assert.equal(audio.status, 0, audio.stderr);
        for (const [source, coverPath] of [["color=c=blue:s=640x640", oldCover], ["testsrc2=s=1200x1200,noise=alls=30:allf=t", newCover]]) {
            const cover = spawnSync("ffmpeg", [
                "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", source,
                "-frames:v", "1", "-q:v", "1", coverPath,
            ], { windowsHide: true, encoding: "utf-8" });
            assert.equal(cover.status, 0, cover.stderr);
        }
        assert.ok(fs.statSync(newCover).size > 65_535, "picture must span multiple Ogg pages");
        assert.equal(await embedAudioCover(audioPath, oldCover), true);
        assert.equal((await compareEmbeddedAudioCover(audioPath, oldCover)).matches, true);
        assert.equal(await embedAudioCover(audioPath, newCover), true);
        assert.equal((await compareEmbeddedAudioCover(audioPath, newCover)).matches, true);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("an unclassifiable container is not reported as lossless", () => {
  // Claiming LOSSLESS for an unknown extension made the file look like it
  // already satisfied a lossless cutoff, suppressing allowed upgrades.
  assert.equal(deriveQuality(".xyz", {}), "UNKNOWN");
  assert.equal(deriveQuality("", {}), "UNKNOWN");
});

test("oversized FLAC artwork keeps the original sidecar and embeds a bounded compatible copy", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-flac-cover-limit-"));
  const file = path.join(root, "audio.flac");
  const cover = path.join(root, "cover.png");
  try {
    const png = new PNG({ width: 2300, height: 2300 });
    randomFillSync(png.data);
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    const original = PNG.sync.write(png, { deflateLevel: 0 });
    fs.writeFileSync(cover, original);
    assert.ok(original.length > 0xffffff);
    const created = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", file], { windowsHide: true, encoding: "utf8" });
    assert.equal(created.status, 0, created.stderr);
    const audioHash = () => {
      const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "hash", "-hash", "sha256", "-"], { windowsHide: true, encoding: "utf8" });
      assert.equal(decoded.status, 0, decoded.stderr);
      return decoded.stdout;
    };
    const before = audioHash();
    assert.equal(await embedAudioCover(file, cover), true);
    const compared = await compareEmbeddedAudioCover(file, cover);
    assert.equal(compared.matches, true);
    assert.deepEqual({ width: compared.target?.width, height: compared.target?.height }, { width: 1200, height: 1200 });
    assert.ok(compared.target!.bytes <= EMBEDDED_AUDIO_COVER_MAX_BYTES);
    assert.ok(fs.readFileSync(cover).equals(original));
    assert.equal(audioHash(), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("24-bit lossless is MAX class, including 24/48", () => {
  assert.equal(deriveQuality(".flac", { bitDepth: 16, sampleRate: 44100 }), "LOSSLESS");
  assert.equal(deriveQuality(".m4a", { codec: "alac", bitDepth: 24, sampleRate: 48000 }), "HIRES_LOSSLESS");
  assert.equal(deriveQuality(".m4a", { codec: "MPEG-4/ALAC", bitDepth: 24, sampleRate: 48000 }), "HIRES_LOSSLESS");
  assert.equal(deriveQuality(".flac", { codec: "MPEG-4/AAC", bitrate: 320000 }), "HIGH", "a suffix cannot turn AAC into lossless audio");
  assert.equal(deriveQuality(".flac", { codec: "unsupported-codec" }), "UNKNOWN");
  assert.equal(deriveQuality(".flac", { bitDepth: 24, sampleRate: 96000 }), "HIRES_LOSSLESS");
});

test("a noisy 1200-pixel PNG is converted to a byte-bounded JPEG for MP3 and origin stays bounded", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-cover-byte-budget-"));
  const directories: string[] = [];
  try {
    const png = new PNG({ width: 1200, height: 1200 });
    randomFillSync(png.data);
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    const original = PNG.sync.write(png, { deflateLevel: 0 });
    const cover = path.join(root, "cover.png");
    fs.writeFileSync(cover, original);
    assert.ok(original.length > EMBEDDED_AUDIO_COVER_MAX_BYTES);
    for (const resolution of [1200, "origin"] as const) {
      const prepared = await prepareEmbeddedAudioCover("track.mp3", cover, directories, resolution);
      const bytes = fs.readFileSync(prepared);
      assert.equal(bytes[0], 0xff);
      assert.equal(bytes[1], 0xd8);
      assert.ok(bytes.length <= EMBEDDED_AUDIO_COVER_MAX_BYTES);
      assert.deepEqual(readImageDimensionsFromBuffer(bytes), { width: 1200, height: 1200 });
      const repeated = await prepareEmbeddedAudioCover("track.mp3", cover, directories, resolution);
      assert.deepEqual(fs.readFileSync(repeated), bytes, "re-preparing from the archival sidecar must be deterministic");
      if (resolution === "origin") {
        assert.equal(await prepareEmbeddedAudioCover("track.mp3", prepared, directories, resolution), prepared);
      }
    }
    assert.deepEqual(fs.readFileSync(cover), original);
  } finally {
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("embedded artwork caps the longest edge and keeps aspect ratio", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-cover-landscape-"));
  const directories: string[] = [];
  try {
    const png = new PNG({ width: 2400, height: 600 });
    png.data.fill(200);
    const cover = path.join(root, "landscape.png");
    fs.writeFileSync(cover, PNG.sync.write(png));
    const prepared = await prepareEmbeddedAudioCover("track.m4a", cover, directories, 1200);
    assert.deepEqual(readImageDimensionsFromBuffer(fs.readFileSync(prepared)), { width: 1200, height: 300 });
    const origin = await prepareEmbeddedAudioCover("track.m4a", cover, directories, "origin");
    assert.deepEqual(readImageDimensionsFromBuffer(fs.readFileSync(origin)), { width: 2400, height: 600 });
  } finally {
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Opus 96 is LOW and Opus 160 is HIGH", () => {
  assert.equal(deriveQuality(".opus", { codec: "opus", bitrate: 96_000 }), "LOW");
  assert.equal(deriveQuality(".opus", { codec: "opus", bitrate: 160_000 }), "HIGH");
  assert.equal(deriveQuality(".m4a", { codec: "aac", bitrate: 256_000 }), "HIGH");
});

test("unknown local quality never satisfies a quality cutoff", () => {
  const profile = UpgradableSpecification.buildEffectiveProfile({
    audio_quality: "high",
    video_quality: "fhd",
    upgrade_existing_files: true,
    extract_flac: true,
    convert_video_mp4: true,
  } as Parameters<typeof UpgradableSpecification.buildEffectiveProfile>[0]);

  assert.equal(UpgradableSpecification.qualityCutoffNotMet(profile, "UNKNOWN"), true);
  assert.equal(UpgradableSpecification.qualityCutoffNotMet(profile, "LOSSLESS"), false);
});


test("Atmos classification requires stream profile evidence and does not infer it from surround", () => {
    for (const codec of ["eac3", "EC-3", "E-AC-3", "ac4"]) {
        assert.equal(deriveQuality(".m4a", {codec, channels: 6, bitrate: 640000}), "UNKNOWN");
    }
    assert.equal(deriveQuality(".m4a", {codec: "eac3", channels: 6, codecProfile: "Dolby Digital Plus + Dolby Atmos"}), "DOLBY_ATMOS");
    assert.equal(deriveQuality(".m4a", {codec: "eac3", channels: 6, codecProfile: "E-AC-3 JOC"}), "DOLBY_ATMOS");
    assert.equal(deriveQuality(".m4a", {codec: "E-AC-3 JOC", channels: 6}), "DOLBY_ATMOS");
    assert.equal(deriveQuality(".m4a", {codec: "eac3", channels: 2, bitrate: 256000}), "HIGH");
    assert.equal(mergeProbedAudioMetrics({codec:"eac3",codecProfile:"JOC"},{codec:"eac3"}).codecProfile, undefined);
    assert.equal(mergeProbedAudioMetrics({codec:"eac3",codecProfile:"JOC"},{}).codecProfile, "JOC");
});

test("native ordinary E-AC-3 surround is not verified as Atmos", async (t) => {
    if (spawnSync("ffmpeg", ["-version"]).status !== 0) { t.skip("ffmpeg not installed"); return; }
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ordinary-surround-"));
    try {
        const file = path.join(folder,"surround.m4a");
        const encoded = spawnSync("ffmpeg",["-v","error","-f","lavfi","-i","anullsrc=r=48000:cl=5.1","-t","1","-c:a","eac3","-b:a","640k","-f","mp4",file]);
        assert.equal(encoded.status,0,encoded.stderr.toString());
        const metrics = await parseAudioFile(file);
        assert.equal(metrics.codec,"eac3");
        assert.equal(metrics.channels,6);
        assert.equal(deriveQuality(".m4a",metrics),"UNKNOWN");
        const raw = path.join(folder,"surround.ec3");
        const extracted = spawnSync("ffmpeg",["-v","error","-i",file,"-c:a","copy","-f","eac3",raw]);
        assert.equal(extracted.status,0,extracted.stderr.toString());
        const rawMetrics = await parseAudioFile(raw);
        assert.equal(rawMetrics.codec,"eac3");
        assert.equal(rawMetrics.channels,6);
        assert.ok(rawMetrics.duration && rawMetrics.duration > 0);
        assert.equal(deriveQuality(".ec3",rawMetrics),"UNKNOWN");
    } finally { fs.rmSync(folder,{recursive:true,force:true}); }
});

test("non-divisor cover dimensions round accurately to the configured longest edge", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-cover-round-"));
  const directories: string[] = [];
  try {
    const png = new PNG({ width: 1700, height: 1700 });
    png.data.fill(180);
    const cover = path.join(root, "cover.png");
    fs.writeFileSync(cover, PNG.sync.write(png));
    const prepared = await prepareEmbeddedAudioCover("track.flac", cover, directories, 1200);
    assert.deepEqual(readImageDimensionsFromBuffer(fs.readFileSync(prepared)), { width: 1200, height: 1200 });
  } finally {
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeMetadataWithCover enforces resolution and byte budget across FLAC, MP3, M4A, OGG, and Opus without touching the sidecar", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async (t) => {
  const { Config } = await import("../config/config.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-cover-multiformat-"));
  const previousMetadata = Config.getMetadataConfig();
  let configuredResolution: "origin" | number = 1200;
  t.mock.method(Config, "getMetadataConfig", () => ({
    ...previousMetadata,
    album_cover_resolution: configuredResolution,
  }));
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  try {
    const png = new PNG({ width: 2300, height: 2300 });
    randomFillSync(png.data);
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    const original = PNG.sync.write(png, { deflateLevel: 0 });
    assert.ok(original.length > 0xffffff, "fixture must exceed FLAC's 24-bit metadata block limit");
    const cover = path.join(root, "cover.png");
    fs.writeFileSync(cover, original);
    const originalHash = sha256(original);

    const containers: Array<{ ext: string; codecArgs: string[] }> = [
      { ext: ".flac", codecArgs: ["-c:a", "flac"] },
      { ext: ".mp3", codecArgs: ["-c:a", "libmp3lame", "-b:a", "192k"] },
      { ext: ".m4a", codecArgs: ["-c:a", "aac", "-b:a", "192k"] },
      { ext: ".ogg", codecArgs: ["-c:a", "libvorbis", "-q:a", "4"] },
      { ext: ".opus", codecArgs: ["-c:a", "libopus", "-b:a", "128k"] },
    ];
    const audioHash = (mediaPath: string) => {
      const decoded = spawnSync("ffmpeg", [
        "-v", "error", "-i", mediaPath, "-map", "0:a:0", "-f", "hash", "-hash", "sha256", "-",
      ], { windowsHide: true, encoding: "utf8" });
      assert.equal(decoded.status, 0, decoded.stderr);
      return decoded.stdout;
    };

    for (const container of containers) {
      const mediaPath = path.join(root, `sample${container.ext}`);
      const generated = spawnSync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-t", "0.5", ...container.codecArgs, mediaPath,
      ], { windowsHide: true, encoding: "utf8" });
      assert.equal(generated.status, 0, `${container.ext}: ${generated.stderr}`);
      const beforeAudio = audioHash(mediaPath);

      const write = await writeMetadataWithCover(mediaPath, { title: "Budget Track" }, [], cover);
      assert.equal(write.success, true, `${container.ext}: ${write.error || "write failed"}`);
      assert.equal(write.coverEmbedded, !OGG_EXTENSIONS.has(container.ext), `${container.ext}: written in one go, except in Ogg`);
      if (!write.coverEmbedded) assert.equal(await embedAudioCover(mediaPath, cover), true);

      const compared = await compareEmbeddedAudioCover(mediaPath, cover);
      assert.equal(compared.matches, true, `${container.ext}: embedded cover must match prepared derivative`);
      assert.deepEqual(
        { width: compared.current?.width, height: compared.current?.height },
        { width: 1200, height: 1200 },
        `${container.ext}: embedded cover must respect 1200px cap`,
      );
      assert.ok((compared.current?.bytes ?? 0) > 0 && (compared.current?.bytes ?? 0) <= EMBEDDED_AUDIO_COVER_MAX_BYTES,
        `${container.ext}: embedded cover must fit byte budget`);
      assert.equal(audioHash(mediaPath), beforeAudio, `${container.ext}: decoded audio must stay intact`);
      assert.equal(sha256(fs.readFileSync(cover)), originalHash, `${container.ext}: sidecar must stay byte-identical`);
    }

    const flacPath = path.join(root, "sample.flac");
    configuredResolution = 600;
    assert.equal((await compareEmbeddedAudioCover(flacPath, cover)).matches, false,
      "changing album_cover_resolution must invalidate the previous embedded derivative");
    assert.equal(await embedAudioCover(flacPath, cover), true);
    const updated = await compareEmbeddedAudioCover(flacPath, cover);
    assert.equal(updated.matches, true);
    assert.deepEqual({ width: updated.current?.width, height: updated.current?.height }, { width: 600, height: 600 });
    assert.ok((updated.current?.bytes ?? 0) <= EMBEDDED_AUDIO_COVER_MAX_BYTES);
    assert.equal(sha256(fs.readFileSync(cover)), originalHash, "original sidecar must stay byte-identical after resize");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseAudioFile probes ffprobe format bitrate for Opus files", async (t) => {
    if (spawnSync("ffmpeg", ["-version"]).status !== 0) { t.skip("ffmpeg not installed"); return; }
    assert.equal(
        shouldProbeAudioMetrics("album/track.opus", { codec: "opus", channels: 2, sampleRate: 48_000, duration: 120 }),
        true,
        "missing bitrate triggers ffprobe",
    );
    assert.equal(
        shouldProbeAudioMetrics("album/track.opus", { codec: "opus", channels: 2, sampleRate: 48_000, duration: 120, bitrate: 128_000 }),
        false,
        "present bitrate skips redundant ffprobe",
    );
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "opus-bitrate-"));
    try {
        const file = path.join(folder, "track.opus");
        const encoded = spawnSync("ffmpeg", [
            "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
            "-c:a", "libopus", "-b:a", "128k", file,
        ]);
        assert.equal(encoded.status, 0, encoded.stderr.toString());
        const metrics = await parseAudioFile(file);
        assert.equal(metrics.codec?.toLowerCase(), "opus");
        assert.ok(
            typeof metrics.bitrate === "number" && metrics.bitrate > 50_000 && metrics.bitrate < 192_000,
            `expected ~128 kbps Opus bitrate, got ${metrics.bitrate}`,
        );
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
});

test("numeric cap always derives deterministic yuvj420p -q:v 4 JPEGs while origin <= 2 MiB passes through", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async (t) => {
  assert.equal(EMBEDDED_AUDIO_COVER_PROFILE, "jpeg-420-q4-v1");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-cover-profile-"));
  const directories: string[] = [];
  const createdTempDirs: string[] = [];
  const realMkdtempSync = fs.mkdtempSync.bind(fs);
  t.mock.method(fs, "mkdtempSync", (prefix: string, options?: fs.EncodingOption) => {
    const dir = realMkdtempSync(prefix, options);
    if (String(prefix).includes("discogenius-embedded-cover-")) createdTempDirs.push(dir);
    return dir;
  });

  try {
    // High-detail 1200x1200 JPEG > 512 KiB and <= 2 MiB (simulates q:v 1/2 yuvj444p provider/legacy art).
    const largeJpeg = path.join(root, "large-1200.jpg");
    const madeLarge = spawnSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=1200x1200,noise=alls=35:allf=t",
      "-frames:v", "1", "-c:v", "mjpeg", "-pix_fmt", "yuvj444p", "-q:v", "1",
      largeJpeg,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(madeLarge.status, 0, madeLarge.stderr);
    const largeBytes = fs.readFileSync(largeJpeg);
    assert.ok(
      largeBytes.length > 512 * 1024 && largeBytes.length <= EMBEDDED_AUDIO_COVER_MAX_BYTES,
      `fixture must sit between 512 KiB and 2 MiB, got ${largeBytes.length}`,
    );

    // Small 1200x1200 JPEG < 512 KiB must still be deterministically derived at numeric cap 1200.
    const smallJpeg = path.join(root, "small-1200.jpg");
    const madeSmall = spawnSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=navy:s=1200x1200",
      "-frames:v", "1", "-c:v", "mjpeg", "-pix_fmt", "yuvj444p", "-q:v", "2",
      smallJpeg,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(madeSmall.status, 0, madeSmall.stderr);
    const smallBytes = fs.readFileSync(smallJpeg);
    assert.ok(smallBytes.length < 512 * 1024, `fixture must be under 512 KiB, got ${smallBytes.length}`);

    // In "origin" mode, JPEGs up to 2 MiB pass through untouched with 0 encodes.
    assert.equal(await prepareEmbeddedAudioCover("track.flac", smallJpeg, directories, "origin"), smallJpeg);
    assert.equal(await prepareEmbeddedAudioCover("track.flac", largeJpeg, directories, "origin"), largeJpeg);
    assert.equal(createdTempDirs.length, 0, "origin passthrough must not spawn ffmpeg");

    // At numeric cap 1200, even a < 512 KiB JPEG is derived to yuvj420p deterministically.
    const smallPrepared = await prepareEmbeddedAudioCover("track.flac", smallJpeg, directories, 1200);
    assert.notEqual(smallPrepared, smallJpeg, "numeric cap must not pass through archival JPEGs verbatim");
    assert.equal(createdTempDirs.length, 1, "expected 1 encode for small JPEG");
    const smallProbe = spawnSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=pix_fmt,width,height", "-of", "json", smallPrepared,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(smallProbe.status, 0, smallProbe.stderr);
    assert.deepEqual(JSON.parse(smallProbe.stdout).streams[0], { pix_fmt: "yuvj420p", width: 1200, height: 1200 });
    const smallRepeated = await prepareEmbeddedAudioCover("track.flac", smallJpeg, directories, 1200);
    assert.deepEqual(fs.readFileSync(smallRepeated), fs.readFileSync(smallPrepared), "derivative must be byte-deterministic");
    assert.equal(createdTempDirs.length, 2);

    // At numeric cap 1200, JPEG > 512 KiB is re-encoded once to yuvj420p and shrunk markedly.
    const prepared = await prepareEmbeddedAudioCover("track.flac", largeJpeg, directories, 1200);
    assert.notEqual(prepared, largeJpeg, "1200x1200 JPEG > 512 KiB must be re-encoded");
    assert.equal(createdTempDirs.length, 3, "expected exactly 1 encode for large JPEG");
    const encodedBytes = fs.readFileSync(prepared);
    assert.ok(encodedBytes.length < largeBytes.length * 0.5, `expected substantial shrink: ${encodedBytes.length} vs ${largeBytes.length}`);
    assert.deepEqual(readImageDimensionsFromBuffer(encodedBytes), { width: 1200, height: 1200 });
    const probe = spawnSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=pix_fmt,width,height", "-of", "json", prepared,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(probe.status, 0, probe.stderr);
    const stream = JSON.parse(probe.stdout).streams[0];
    assert.equal(stream.pix_fmt, "yuvj420p");
    assert.equal(stream.width, 1200);
    assert.equal(stream.height, 1200);
    assert.deepEqual(fs.readFileSync(largeJpeg), largeBytes, "archival sidecar must stay untouched");

    // coverPrepared: true avoids re-encoding in compareEmbeddedAudioCover and writeMetadataWithCover.
    const flac = path.join(root, "prepared-reuse.flac");
    const madeFlac = spawnSync("ffmpeg", [
      "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.2", "-c:a", "flac", flac,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(madeFlac.status, 0, madeFlac.stderr);
    const beforeReuse = createdTempDirs.length;
    const wrote = await writeMetadataWithCover(flac, { title: "Prepared" }, [], prepared, { coverPrepared: true });
    assert.equal(wrote.success, true, wrote.error);
    assert.equal(wrote.coverEmbedded, true);
    const compared = await compareEmbeddedAudioCover(flac, prepared, { coverPrepared: true });
    assert.equal(compared.matches, true);
    assert.equal(createdTempDirs.length, beforeReuse, "coverPrepared must skip prepareEmbeddedAudioCover");
  } finally {
    for (const dir of directories) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
