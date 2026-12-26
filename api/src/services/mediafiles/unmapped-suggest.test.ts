import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import express from "express";

import {
    closeActiveSchemaDb,
    openActiveSchemaDb,
    prepareActiveSchemaEnv,
    resetActiveSchemaRows,
} from "../../test-support/active-schema-fixture.js";
import type { AcoustIdIdentificationResult } from "./acoustid-identification-service.js";

const { tempDir } = prepareActiveSchemaEnv("unmapped-suggest");
const { db, dbModule } = await openActiveSchemaDb();
const { Config } = await import("../config/config.js");
const { DAMAGED_FILE_REASON, ensurePlayableAudio } = await import("./audio-damage.js");
const { CanonicalManualImportService } = await import("./canonical-manual-import-service.js");
const {
    hasReservedDirectorySegment,
    isUnreadableAudio,
    measureUnmappedMedia,
    pruneReservedUnmappedFiles,
    registerUnmappedMedia,
    saveUnmappedFile,
    unreadableAudioReason,
} = await import("./library-scan-root-review.js");
const { DiskScanService } = await import("./library-scan.js");
const { ManualImportService } = await import("./manual-import-service.js");
const { UnmappedFileRepository } = await import("./unmapped-file-repository.js");
const { UnmappedFilesService, groupTracksForSuggestion, picardSimilarity } = await import("./unmapped-files.js");
const { default: unmappedRouter } = await import("../../routes/unmapped.js");

const musicRoot = path.join(tempDir, "music");
const originalGetMusicPath = Config.getMusicPath;
const originalGetSpatialPath = Config.getSpatialPath;
const originalGetVideoPath = Config.getVideoPath;
Config.getMusicPath = () => musicRoot;
Config.getSpatialPath = () => path.join(tempDir, "spatial");
Config.getVideoPath = () => path.join(tempDir, "videos");
fs.mkdirSync(musicRoot, { recursive: true });
fs.mkdirSync(path.join(tempDir, "spatial"), { recursive: true });
fs.mkdirSync(path.join(tempDir, "videos"), { recursive: true });

after(() => {
    Config.getMusicPath = originalGetMusicPath;
    Config.getSpatialPath = originalGetSpatialPath;
    Config.getVideoPath = originalGetVideoPath;
    closeActiveSchemaDb(dbModule, tempDir);
});

const TABLES = [
    "commands",
    "TrackFiles",
    "Tracks",
    "Recordings",
    "AlbumEditions",
    "Albums",
    "ArtistMetadata",
    "UnmappedFiles",
    "LibraryEditions",
    "LibraryAlbums",
    "Libraries",
    "MetadataProfiles",
    "quality_profiles",
];

beforeEach(() => {
    resetActiveSchemaRows(db, TABLES);
    db.prepare(`
        INSERT INTO MetadataProfiles (
            id, name, release_type_policy, explicit_policy, require_provider_availability, redundancy_enabled
        ) VALUES (1, 'Default', '{}', 'allow', 1, 0)
    `).run();
    db.prepare(`
        INSERT INTO quality_profiles (
            id, name, allowed_source_formats, preference_order, cutoff,
            continue_upgrades, fallback_policy, output_format, transcode_policy
        ) VALUES (1, 'High', '["lossless"]', '["lossless"]', 'lossless', 0, 'none', '{}', 'preserve')
    `).run();
    db.prepare(`
        INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
        VALUES (1, 'Stereo', ?, 1, 1)
    `).run(musicRoot);
});

function makeService() {
    return new UnmappedFilesService(
        new UnmappedFileRepository(db),
        async () => ({ candidates: [] }) as unknown as AcoustIdIdentificationResult,
        async () => ({ tags: {}, durationSeconds: null }),
    );
}

function seedLooseTrackCatalog() {
    db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'mbid-dinah', 'Dinah Washington')").run();
    db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (2, 'mbid-seekers', 'The Seekers')").run();
    db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (3, 'mbid-sinatra', 'Frank Sinatra')").run();

    db.prepare(`
        INSERT INTO Albums (id, mbid, artist_mbid, artist_metadata_id, title, primary_type, secondary_types, first_release_date)
        VALUES (10, 'rg-dinah-studio', 'mbid-dinah', 1, 'After Hours with Miss D', 'Album', '[]', '1954-01-01')
    `).run();
    db.prepare(`
        INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, artist_metadata_id, title, status, date)
        VALUES (100, 'ed-dinah-studio', 10, 'rg-dinah-studio', 'mbid-dinah', 1, 'After Hours with Miss D', 'Official', '1954-01-01')
    `).run();
    db.prepare(`
        INSERT INTO Recordings (id, mbid, artist_mbid, artist_metadata_id, title, length_ms, is_video)
        VALUES (1000, 'rec-teach-dinah', 'mbid-dinah', 1, 'Teach Me Tonight', 165000, 0)
    `).run();
    db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
        VALUES (10000, 'tr-teach-dinah-studio', 100, 'ed-dinah-studio', 1000, 'rec-teach-dinah', 1, 8, 'Teach Me Tonight', 165000)
    `).run();

    // Compilation carrying the same recording at a different position.
    db.prepare(`
        INSERT INTO Albums (id, mbid, artist_mbid, artist_metadata_id, title, primary_type, secondary_types, first_release_date)
        VALUES (11, 'rg-dinah-comp', 'mbid-dinah', 1, 'Greatest Hits', 'Album', '["Compilation"]', '1999-01-01')
    `).run();
    db.prepare(`
        INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, artist_metadata_id, title, status, date)
        VALUES (101, 'ed-dinah-comp', 11, 'rg-dinah-comp', 'mbid-dinah', 1, 'Greatest Hits', 'Official', '1999-01-01')
    `).run();
    db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
        VALUES (10001, 'tr-teach-dinah-comp', 101, 'ed-dinah-comp', 1000, 'rec-teach-dinah', 1, 3, 'Teach Me Tonight', 165000)
    `).run();

    // Cover by another artist.
    db.prepare(`
        INSERT INTO Albums (id, mbid, artist_mbid, artist_metadata_id, title, primary_type, secondary_types, first_release_date)
        VALUES (12, 'rg-sinatra', 'mbid-sinatra', 3, 'Ring-a-Ding-Ding!', 'Album', '[]', '1961-01-01')
    `).run();
    db.prepare(`
        INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, artist_metadata_id, title, status, date)
        VALUES (102, 'ed-sinatra', 12, 'rg-sinatra', 'mbid-sinatra', 3, 'Ring-a-Ding-Ding!', 'Official', '1961-01-01')
    `).run();
    db.prepare(`
        INSERT INTO Recordings (id, mbid, artist_mbid, artist_metadata_id, title, length_ms, is_video)
        VALUES (1001, 'rec-teach-sinatra', 'mbid-sinatra', 3, 'Teach Me Tonight', 170000, 0)
    `).run();
    db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
        VALUES (10002, 'tr-teach-sinatra', 102, 'ed-sinatra', 1001, 'rec-teach-sinatra', 1, 8, 'Teach Me Tonight', 170000)
    `).run();

    // The Seekers - Rattler
    db.prepare(`
        INSERT INTO Albums (id, mbid, artist_mbid, artist_metadata_id, title, primary_type, secondary_types, first_release_date)
        VALUES (20, 'rg-seekers', 'mbid-seekers', 2, 'The Seekers', 'Album', '[]', '1964-01-01')
    `).run();
    db.prepare(`
        INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, artist_metadata_id, title, status, date)
        VALUES (200, 'ed-seekers', 20, 'rg-seekers', 'mbid-seekers', 2, 'The Seekers', 'Official', '1964-01-01')
    `).run();
    db.prepare(`
        INSERT INTO Recordings (id, mbid, artist_mbid, artist_metadata_id, title, length_ms, is_video)
        VALUES (2000, 'rec-rattler', 'mbid-seekers', 2, 'Rattler', 142000, 0)
    `).run();
    db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
        VALUES (20000, 'tr-rattler', 200, 'ed-seekers', 2000, 'rec-rattler', 1, 11, 'Rattler', 142000)
    `).run();
}

test("excludes .discogenius-staging from root review and prunes existing staging rows", async () => {
    const stagedFile = path.join(musicRoot, ".discogenius-staging", "tidal", "job_42", "01 - Temp.flac");
    fs.mkdirSync(path.dirname(stagedFile), { recursive: true });
    fs.writeFileSync(stagedFile, "audio");
    const realFile = path.join(musicRoot, "The Seekers", "11 - Rattler.flac");
    fs.mkdirSync(path.dirname(realFile), { recursive: true });
    fs.writeFileSync(realFile, "audio");

    assert.equal(hasReservedDirectorySegment(stagedFile, musicRoot), true);
    assert.equal(hasReservedDirectorySegment("C:\\music\\.discogenius-staging\\a\\01.flac", "music"), true);
    assert.equal(hasReservedDirectorySegment(path.join(musicRoot, "Artist", "my.discogenius-notes.flac"), musicRoot), false);

    assert.equal(await registerUnmappedMedia({ path: stagedFile, rootPath: musicRoot, libraryRoot: "music" }), false);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM UnmappedFiles").get() as { n: number }).n, 0);

    // Seed pre-existing staging + real rows while both files exist on disk.
    db.prepare(`
        INSERT INTO UnmappedFiles (file_path, relative_path, library_root, filename, extension, file_size)
        VALUES (?, '.discogenius-staging/tidal/job_42/01 - Temp.flac', 'music', '01 - Temp.flac', 'flac', 5)
    `).run(stagedFile);
    db.prepare(`
        INSERT INTO UnmappedFiles (file_path, relative_path, library_root, filename, extension, file_size)
        VALUES (?, 'The Seekers/11 - Rattler.flac', 'music', '11 - Rattler.flac', 'flac', 5)
    `).run(realFile);

    assert.equal(pruneReservedUnmappedFiles(), 1);
    assert.deepEqual(
        db.prepare("SELECT filename FROM UnmappedFiles").pluck().all(),
        ["11 - Rattler.flac"],
    );

    // Also verify DiskScanService.pruneUnmappedFiles() prunes staging rows directly.
    db.prepare(`
        INSERT INTO UnmappedFiles (file_path, relative_path, library_root, filename, extension, file_size)
        VALUES (?, '.discogenius-staging/tidal/job_42/01 - Temp.flac', 'music', '01 - Temp.flac', 'flac', 5)
    `).run(stagedFile);
    assert.equal(await DiskScanService.pruneUnmappedFiles(), 1);
    assert.deepEqual(
        db.prepare("SELECT filename FROM UnmappedFiles").pluck().all(),
        ["11 - Rattler.flac"],
    );
});

test("populates detected_track from filename and derives audio_quality from probed technical fields", async () => {
    const seekersPath = path.join(musicRoot, "The Seekers", "11 - Rattler.flac");
    const dinahPath = path.join(musicRoot, "Dinah Washington", "08 - Teach Me Tonight.m4a");
    fs.mkdirSync(path.dirname(seekersPath), { recursive: true });
    fs.mkdirSync(path.dirname(dinahPath), { recursive: true });
    fs.writeFileSync(seekersPath, "flac-bytes");
    fs.writeFileSync(dinahPath, "m4a-bytes");

    const stats = fs.statSync(seekersPath);
    const flacMetrics = await measureUnmappedMedia(seekersPath, {
        codec: "FLAC",
        bitsPerSample: 24,
        sampleRate: 96000,
        bitrate: 2800000,
        numberOfChannels: 2,
        duration: 142,
    } as any);
    assert.equal(flacMetrics.audioQuality, "HIRES_LOSSLESS");

    saveUnmappedFile({
        path: seekersPath,
        relativePath: "The Seekers/11 - Rattler.flac",
        libraryRoot: "music",
        stats,
        metrics: { ...flacMetrics, audioQuality: null },
        artist: "The Seekers",
        album: null,
        title: "",
        reason: "Manual review required after root folder scan",
    });

    await registerUnmappedMedia({
        path: dinahPath,
        rootPath: musicRoot,
        libraryRoot: "music",
        metadata: {
            common: { artist: "Dinah Washington", title: "   " },
            format: { codec: "AAC", bitrate: 256000, sampleRate: 44100, numberOfChannels: 2, duration: 165 },
        } as any,
    });

    const listed = makeService().listFiles().items;
    const seekers = listed.find((item) => item.filename === "11 - Rattler.flac")!;
    const dinah = listed.find((item) => item.filename === "08 - Teach Me Tonight.m4a")!;
    assert.equal(seekers.detected_track, "Rattler");
    assert.equal(seekers.audio_quality, "HIRES_LOSSLESS");
    assert.equal(dinah.detected_track, "Teach Me Tonight");
    assert.equal(dinah.audio_quality, "HIGH");

    // Re-save with explicit blank title preserves nothing blank and persists backfill on recheck.
    await makeService().recheckExistingUnmappedFiles();
    const storedSeekers = db.prepare("SELECT detected_track, audio_quality FROM UnmappedFiles WHERE file_path = ?").get(seekersPath) as {
        detected_track: string | null;
        audio_quality: string | null;
    };
    assert.equal(storedSeekers.detected_track, "Rattler");
    assert.equal(storedSeekers.audio_quality, "HIRES_LOSSLESS");
});

test("suggests ranked releases for single loose tracks without album tags (Teach Me Tonight & Rattler)", async () => {
    seedLooseTrackCatalog();
    const dinahPath = path.join(musicRoot, "Dinah Washington Loose", "08 - Teach Me Tonight.m4a");
    const seekersPath = path.join(musicRoot, "The Seekers Loose", "11 - Rattler.flac");
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size, duration, detected_artist, detected_album, detected_track)
        VALUES (1, ?, 'Dinah Washington Loose/08 - Teach Me Tonight.m4a', 'music', '08 - Teach Me Tonight.m4a', 'm4a', 1000, 165, 'Dinah Washington', NULL, '')
    `).run(dinahPath);
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size, duration, detected_artist, detected_album, detected_track)
        VALUES (2, ?, 'The Seekers Loose/11 - Rattler.flac', 'music', '11 - Rattler.flac', 'flac', 1000, 142, 'The Seekers', NULL, NULL)
    `).run(seekersPath);

    const response = await makeService().suggestForFileIds([1, 2]);
    assert.equal(response.groups.length, 2);

    const dinahGroup = response.groups.find((group) => group.fileIds.includes(1))!;
    assert.equal(dinahGroup.inferredArtist, "Dinah Washington");
    assert.equal(dinahGroup.inferredAlbum, null);
    assert.ok(dinahGroup.suggestions.length >= 2);
    assert.equal(dinahGroup.suggestions[0].albumId, 10);
    assert.equal(dinahGroup.suggestions[0].albumMbid, "rg-dinah-studio");
    assert.equal(dinahGroup.suggestions[0].editionId, 100);
    assert.equal(dinahGroup.suggestions[0].editionMbid, "ed-dinah-studio");
    assert.equal(dinahGroup.suggestions[0].artistName, "Dinah Washington");
    assert.equal(dinahGroup.suggestions[0].albumTitle, "After Hours with Miss D");
    assert.equal(dinahGroup.suggestions[0].releaseDate, "1954-01-01");
    assert.equal(dinahGroup.suggestions[0].confidence, "high");
    assert.ok(dinahGroup.suggestions[0].score >= 85);
    assert.deepEqual(dinahGroup.suggestions[0].matchedTracks.map((m) => ({ fileId: m.fileId, trackId: m.trackId, trackTitle: m.trackTitle })), [
        { fileId: 1, trackId: 10000, trackTitle: "Teach Me Tonight" },
    ]);

    const seekersGroup = response.groups.find((group) => group.fileIds.includes(2))!;
    assert.equal(seekersGroup.suggestions[0].albumId, 20);
    assert.equal(seekersGroup.suggestions[0].editionId, 200);
    assert.equal(seekersGroup.suggestions[0].confidence, "high");
    assert.equal(seekersGroup.suggestions[0].matchedTracks[0].trackId, 20000);
    assert.equal(seekersGroup.suggestions[0].matchedTracks[0].trackTitle, "Rattler");
});

test("Picard margin ranking downgrades confidence when two official releases tie closely", async () => {
    seedLooseTrackCatalog();
    db.prepare(`
        INSERT INTO Albums (id, mbid, artist_mbid, artist_metadata_id, title, primary_type, secondary_types, first_release_date)
        VALUES (13, 'rg-dinah-alt', 'mbid-dinah', 1, 'Dinah Sings', 'Album', '[]', '1954-06-01')
    `).run();
    db.prepare(`
        INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, artist_metadata_id, title, status, date)
        VALUES (103, 'ed-dinah-alt', 13, 'rg-dinah-alt', 'mbid-dinah', 1, 'Dinah Sings', 'Official', '1954-06-01')
    `).run();
    db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
        VALUES (10003, 'tr-teach-dinah-alt', 103, 'ed-dinah-alt', 1000, 'rec-teach-dinah', 1, 8, 'Teach Me Tonight', 165000)
    `).run();
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size, duration, detected_artist, detected_track)
        VALUES (10, ?, '08 - Teach Me Tonight.m4a', 'music', '08 - Teach Me Tonight.m4a', 'm4a', 1000, 165, 'Dinah Washington', 'Teach Me Tonight')
    `).run(path.join(musicRoot, "Dinah Washington", "08 - Teach Me Tonight.m4a"));

    const res = await makeService().suggestForFileIds([10]);
    const suggestions = res.groups[0].suggestions;
    assert.ok(suggestions.length >= 2);
    assert.equal(suggestions[0].confidence, "medium");
    assert.match(suggestions[0].reason, /close runner-up/);
    assert.ok(picardSimilarity("Teach Me Tonight", "Teach Me Tonight (Remastered)") > 0.8);
});

test("groups multi-disc CD1/CD2 folders together and splits loose tracks from different artists", () => {
    const fileStub = (id: number, filePath: string, artist: string | null, album: string | null) => ({
        file: {
            id,
            file_path: filePath,
            relative_path: filePath,
            library_root: "music",
            filename: path.basename(filePath),
            extension: "flac",
            file_size: 100,
            duration: 180,
            bitrate: null,
            sample_rate: null,
            bit_depth: null,
            channels: null,
            codec: "FLAC",
            detected_artist: artist,
            detected_album: album,
            detected_track: null,
            audio_quality: "LOSSLESS",
            reason: null,
            ignored: false,
        },
        dir: path.dirname(filePath).replace(/\\/g, "/"),
        artist,
        artistMbid: null,
        album,
        albumMbid: null,
        releaseMbid: null,
        recordingMbid: null,
        title: path.basename(filePath),
        trackNumber: 1,
        discNumber: 1,
        durationSeconds: 180,
        damaged: false,
    });

    const multiDisc = groupTracksForSuggestion([
        fileStub(1, "/music/Artist/Box/CD1/01 - One.flac", "Artist", "Box"),
        fileStub(2, "/music/Artist/Box/CD2/01 - Two.flac", "Artist", "Box"),
    ]);
    assert.equal(multiDisc.length, 1);
    assert.deepEqual(multiDisc[0].items.map((item) => item.file.id).sort(), [1, 2]);
    assert.equal(multiDisc[0].groupKey, "/music/Artist/Box");

    const discNamed = groupTracksForSuggestion([
        fileStub(3, "/music/Artist/Album Disc 1/01 - A.flac", "Artist", "Album"),
        fileStub(4, "/music/Artist/Album Disc 2/01 - B.flac", "Artist", "Album"),
    ]);
    assert.equal(discNamed.length, 1);
    assert.deepEqual(discNamed[0].items.map((item) => item.file.id).sort(), [3, 4]);

    const looseMixed = groupTracksForSuggestion([
        fileStub(5, "/music/Unsorted/08 - Teach Me Tonight.m4a", "Dinah Washington", null),
        fileStub(6, "/music/Unsorted/11 - Rattler.flac", "The Seekers", null),
    ]);
    assert.equal(looseMixed.length, 2);
});

test("refuses 0-byte, 0-duration, and damaged audio across scan, suggest, and manual import", async () => {
    seedLooseTrackCatalog();
    const emptyFile = path.join(musicRoot, "empty.flac");
    fs.writeFileSync(emptyFile, Buffer.alloc(0));
    const validMetrics = {
        duration: 180, bitrate: 900000, sampleRate: 44100, bitDepth: 16, channels: 2, codec: "FLAC", audioQuality: "LOSSLESS",
    };

    assert.equal(isUnreadableAudio(emptyFile, validMetrics, 0), true);
    assert.equal(unreadableAudioReason(emptyFile, validMetrics, 0), "empty file (0 bytes)");
    assert.equal(isUnreadableAudio(path.join(musicRoot, "zero.flac"), { ...validMetrics, duration: 0 }, 1024), true);
    assert.equal(isUnreadableAudio(path.join(musicRoot, "neg.m4a"), { ...validMetrics, duration: -2 }, 1024), true);
    assert.equal(isUnreadableAudio(path.join(musicRoot, "cover.jpg"), { ...validMetrics, codec: null }, 0), false);

    assert.equal(await ensurePlayableAudio(emptyFile), "file is empty (0 bytes)");

    assert.equal(await registerUnmappedMedia({ path: emptyFile, rootPath: musicRoot, libraryRoot: "music" }), true);
    const emptyRow = db.prepare("SELECT id, reason FROM UnmappedFiles WHERE file_path = ?").get(emptyFile) as { id: number; reason: string };
    assert.equal(emptyRow.reason, DAMAGED_FILE_REASON);

    // Suggest never returns matches for damaged files.
    const suggested = await makeService().suggestForFileIds([emptyRow.id]);
    assert.deepEqual(suggested.groups[0].suggestions, []);

    // CanonicalManualImportService refuses 0-byte, 0-duration, and ensurePlayable failures before calling importer.
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size, duration)
        VALUES (50, '/incoming/zero-dur.flac', 'zero-dur.flac', '/incoming', 'zero-dur.flac', 'flac', 2048, 0)
    `).run();
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size, duration)
        VALUES (51, '/incoming/corrupt.flac', 'corrupt.flac', '/incoming', 'corrupt.flac', 'flac', 2048, 165)
    `).run();

    let importerCalled = false;
    const importer = new CanonicalManualImportService(
        db,
        async () => {
            importerCalled = true;
            return { requested: 0, imported: 0, duplicates: 0, skipped: 0, importedFileIds: {} };
        },
        async () => ({ status: "unverified", verified: false, reason: "no_match", matchedRecordingId: null, detectedRecordingIds: [], detectedLabel: null, expectedLabel: "" }),
        async (filePath) => filePath.includes("corrupt") ? "Invalid data found when processing input" : null,
    );
    const result = await importer.import({
        libraryId: 1,
        editionId: 100,
        mappings: [
            { unmappedFileId: emptyRow.id, trackId: 10000 },
            { unmappedFileId: 50, trackId: 10000 },
        ].slice(0, 1),
    });
    assert.equal(importerCalled, false);
    assert.equal(result.imported, 0);
    assert.equal(result.reviewReasons?.[String(emptyRow.id)], DAMAGED_FILE_REASON);

    const zeroDurResult = await importer.import({
        libraryId: 1,
        editionId: 100,
        mappings: [{ unmappedFileId: 50, trackId: 10000 }],
    });
    assert.equal(importerCalled, false);
    assert.equal(zeroDurResult.imported, 0);
    assert.equal(zeroDurResult.reviewReasons?.["50"], DAMAGED_FILE_REASON);

    const corruptResult = await importer.import({
        libraryId: 1,
        editionId: 100,
        mappings: [{ unmappedFileId: 51, trackId: 10000 }],
    });
    assert.equal(importerCalled, false);
    assert.equal(corruptResult.imported, 0);
    assert.equal(corruptResult.reviewReasons?.["51"], DAMAGED_FILE_REASON);
});

test("ManualImportService no longer falls back to provider.getTrack/getAlbumTracks for non-MBID audio", async () => {
    const filePath = path.join(musicRoot, "legacy.flac");
    fs.writeFileSync(filePath, "audio");
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size)
        VALUES (77, ?, 'legacy.flac', 'music', 'legacy.flac', 'flac', 5)
    `).run(filePath);

    const { streamingProviderManager } = await import("../providers/index.js");
    let getTrackCalls = 0;
    let getAlbumTracksCalls = 0;
    const originalGetDefault = streamingProviderManager.getDefaultStreamingProvider;
    streamingProviderManager.getDefaultStreamingProvider = () => ({
        id: "tidal",
        getTrack: async () => { getTrackCalls++; throw new Error("should not be called"); },
        getAlbumTracks: async () => { getAlbumTracksCalls++; throw new Error("should not be called"); },
    } as any);
    try {
        const summary = await new ManualImportService().bulkImportUnmapped([{ id: 77, providerId: "123456" }]);
        assert.equal(summary.imported, 0);
        assert.equal(summary.skipped, 1);
        assert.equal(getTrackCalls, 0);
        assert.equal(getAlbumTracksCalls, 0);
    } finally {
        streamingProviderManager.getDefaultStreamingProvider = originalGetDefault;
    }
});

test("POST /api/v1/unmapped/suggest validates input and returns contract payload", async () => {
    seedLooseTrackCatalog();
    db.prepare(`
        INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension, file_size, duration, detected_artist, detected_track)
        VALUES (9, ?, 'Dinah Washington/08 - Teach Me Tonight.m4a', 'music', '08 - Teach Me Tonight.m4a', 'm4a', 1000, 165, 'Dinah Washington', '')
    `).run(path.join(musicRoot, "Dinah Washington", "08 - Teach Me Tonight.m4a"));

    const app = express();
    app.use(express.json());
    app.use("/api/v1/unmapped", unmappedRouter);
    const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/v1/unmapped/suggest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });

    try {
        assert.equal((await post({ fileIds: [] })).status, 400);
        assert.equal((await post({ fileIds: [0] })).status, 400);
        assert.equal((await post({ fileIds: Array.from({ length: 101 }, (_, i) => i + 1) })).status, 400);
        assert.equal((await post({ fileIds: [9], extra: true })).status, 400);

        const ok = await post({ fileIds: [9], folder: "Dinah Washington" });
        assert.equal(ok.status, 200);
        const body = await ok.json() as { groups: Array<{ groupKey: string; fileIds: number[]; suggestions: Array<{ albumId: number; editionId: number; matchedTracks: Array<{ fileId: number; trackId: number; trackTitle: string; score: number }> }> }> };
        assert.equal(body.groups.length, 1);
        assert.deepEqual(body.groups[0].fileIds, [9]);
        assert.equal(body.groups[0].suggestions[0].albumId, 10);
        assert.equal(body.groups[0].suggestions[0].editionId, 100);
        assert.equal(body.groups[0].suggestions[0].matchedTracks[0].trackId, 10000);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
