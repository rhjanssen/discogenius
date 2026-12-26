import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedAcceptedProviderTrackMatch } from "../../test-support/normalized-provider-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-metadata-files-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.metadata-files.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let metadataFilesModule: typeof import("./metadata-files.js");
let lyricService: typeof import("../extras/lyrics/lyric-service.js");

before(async () => {
    dbModule = await import("../../database.js");
    metadataFilesModule = await import("./metadata-files.js");
    lyricService = await import("../extras/lyrics/lyric-service.js");
    dbModule.initDatabase();
});

beforeEach(() => {
    fs.rmSync(path.join(tempDir, "media-cover"), { recursive: true, force: true });
    fs.rmSync(path.join(tempDir, "video-thumbnail-tests"), { recursive: true, force: true });
    dbModule.db.prepare("DELETE FROM LyricFiles").run();
    dbModule.db.prepare("DELETE FROM MetadataFiles").run();
    dbModule.db.prepare("DELETE FROM ExtraFiles").run();
    dbModule.db.prepare("DELETE FROM TrackFiles").run();
    dbModule.db.prepare("DELETE FROM ProviderItems").run();
    dbModule.db.prepare("DELETE FROM RecordingRelations").run();
    dbModule.db.prepare("DELETE FROM Tracks").run();
    dbModule.db.prepare("DELETE FROM AlbumEditions").run();
    dbModule.db.prepare("DELETE FROM Albums").run();
    dbModule.db.prepare("DELETE FROM LibraryArtists").run();
    dbModule.db.prepare("DELETE FROM Recordings").run();
    dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
    dbModule.closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedMusicBrainzMetadata() {
    dbModule.db.prepare(`
        INSERT INTO ArtistMetadata (id, mbid, name) VALUES (?, ?, ?)`).run(100, "artist-mbid-100", "The Example Artist");

dbModule.db.prepare(`
        INSERT INTO Albums(mbid, artist_mbid, title, first_release_date, primary_type, review_text, genres)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("release-group-mbid-200", "artist-mbid-100", "Example Album", "2024-02-03", "Album", "Album review with <markup>", JSON.stringify(["Indie Pop", "Synth-pop"]));
    dbModule.db.prepare(`
        INSERT INTO AlbumEditions(mbid, release_group_mbid, artist_mbid, title, date, barcode, media_count, track_count, label)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("album-mbid-200", "release-group-mbid-200", "artist-mbid-100", "Example Album", "2024-02-03", "123456789012", 1, 1, JSON.stringify(["Virgin Records"]));
    dbModule.db.prepare(`
        INSERT INTO Recordings(mbid, artist_mbid, title, is_video, release_date, isrcs)
        VALUES(?, ?, ?, ?, ?, ?)
    `).run("recording-mbid-300", "artist-mbid-100", "Example Track", 0, "2024-02-03", JSON.stringify(["GBUM72300001"]));
    dbModule.db.prepare(`
        INSERT INTO Tracks(mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("track-mbid-300", "album-mbid-200", "recording-mbid-300", 1, 1, "Example Track", 180000);

      // Release + track offers linked to the canonical release/track through the
      // typed match authority (ProviderEditionMembers + accepted Provider*Matches).
      seedAcceptedProviderTrackMatch(dbModule.db, {
          provider: "tidal",
          providerEditionId: "200",
          providerTrackId: "300",
          releaseMbid: "album-mbid-200",
          trackMbid: "track-mbid-300",
      });
      dbModule.db.prepare(`
          UPDATE ProviderItems
          SET upc = '123456789012', duration_ms = 180, release_date = '2024-02-03',
              title = 'Example Album'
          WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = '200'
      `).run();
      dbModule.db.prepare(`
          UPDATE ProviderItems
          SET duration_ms = 180, title = 'Example Track'
          WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = '300'
      `).run();
      dbModule.db.prepare(`
          INSERT INTO Recordings(mbid, artist_mbid, title, is_video, release_date, length_ms, credits)
          VALUES(?, ?, ?, ?, ?, ?, ?)
      `).run("video-mbid-400", "artist-mbid-100", "Example Video", 1, "2024-02-03", 210000, JSON.stringify([{ name: "The Example Artist" }, { name: "Guest Artist" }]));
    const videoRecordingId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get("video-mbid-400") as { id: number }).id;
      const videoItem = dbModule.db.prepare(`
          INSERT INTO ProviderItems(
      provider, entity_type, provider_id, title, duration_ms, release_date
    ) VALUES (?, ?, ?, ?, ?, ?)
    RETURNING id
      `).get( "tidal", "video", "400", "Example Video", 210, "2024-02-03" ) as { id: number };
    dbModule.db.prepare(`
        INSERT INTO ProviderVideoMatches (
          provider_video_item_id, recording_id, match_state, decision_source,
          confidence, method, matcher_version
        ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
    `).run(videoItem.id, videoRecordingId);
    // The video's album identity is derived from its related audio recording.
    const audioRecordingId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
        .get("recording-mbid-300") as { id: number }).id;
    dbModule.db.prepare(`
        INSERT INTO RecordingRelations (
          source_recording_id, target_recording_id, relation_type, confidence
        ) VALUES (?, ?, 'provider_video_for', 0.95)
    `).run(videoRecordingId, audioRecordingId);
}

test("Jellyfin NFO files use canonical local metadata and include MusicBrainz IDs", async () => {
    seedMusicBrainzMetadata();

    const artistPath = path.join(tempDir, "artist.nfo");
    const albumPath = path.join(tempDir, "album.nfo");
    const videoPath = path.join(tempDir, "video.nfo");

    await metadataFilesModule.saveArtistNfoFile("100", artistPath);
    await metadataFilesModule.saveAlbumNfoFile("release-group-mbid-200", albumPath, {
        releaseGroupMbid: "release-group-mbid-200",
        releaseMbid: "album-mbid-200",
        provider: "tidal",
        providerAlbumId: "200",
    });
    metadataFilesModule.saveVideoNfoFile("tidal", "400", videoPath);

    const artistNfo = fs.readFileSync(artistPath, "utf-8");
    assert.match(artistNfo, /<artist>/);
    // Kodi reads these two names case-sensitively.
    assert.match(artistNfo, /<musicBrainzArtistID>artist-mbid-100<\/musicBrainzArtistID>/);
    assert.match(artistNfo, /<sortname>/);
    assert.deepEqual(fs.readdirSync(tempDir).filter((name) => name.startsWith(".discogenius-")), []);
    assert.match(artistNfo, /<uniqueid type="MusicBrainzArtist" default="true">artist-mbid-100<\/uniqueid>/);

    const albumNfo = fs.readFileSync(albumPath, "utf-8");
    assert.match(albumNfo, /<album>/);
    assert.match(albumNfo, /<musicbrainzalbumid>album-mbid-200<\/musicbrainzalbumid>/);
    assert.match(albumNfo, /<musicbrainzreleasegroupid>release-group-mbid-200<\/musicbrainzreleasegroupid>/);
    assert.match(albumNfo, /<musicbrainzalbumartistid>artist-mbid-100<\/musicbrainzalbumartistid>/);
    assert.match(albumNfo, /<uniqueid type="MusicBrainzTrack" default="false">track-mbid-300<\/uniqueid>/);
    assert.match(albumNfo, /<uniqueid type="MusicBrainzRecording" default="false">recording-mbid-300<\/uniqueid>/);
    assert.match(albumNfo, /Album review with &lt;markup&gt;/);
    assert.match(albumNfo, /<genre>Indie Pop<\/genre>/);
    assert.match(albumNfo, /<genre>Synth-pop<\/genre>/);
    assert.match(albumNfo, /<label>Virgin Records<\/label>/);
    assert.match(albumNfo, /<upc>123456789012<\/upc>/);
    assert.match(albumNfo, /<isrc>GBUM72300001<\/isrc>/);
    assert.match(albumNfo, /<duration>03:00<\/duration>/);

    const videoNfo = fs.readFileSync(videoPath, "utf-8");
    assert.match(videoNfo, /<musicvideo>/);
    assert.match(videoNfo, /<musicbrainzartistid>artist-mbid-100<\/musicbrainzartistid>/);
    assert.match(videoNfo, /<musicbrainzalbumid>album-mbid-200<\/musicbrainzalbumid>/);
    assert.match(videoNfo, /<uniqueid type="MusicBrainzRecording" default="true">video-mbid-400<\/uniqueid>/);
    assert.match(videoNfo, /<uniqueid type="tidalVideo" default="false">400<\/uniqueid>/);
    assert.match(videoNfo, /<artist>The Example Artist<\/artist>/);
    assert.match(videoNfo, /<artist>Guest Artist<\/artist>/);
    assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderAlbums'").get(), undefined);
    assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderMedia'").get(), undefined);
});

test("NFO files name every artist and album by MusicBrainz ID, and leave an unknown year out", async () => {
    seedMusicBrainzMetadata();
    const { db } = dbModule;
    db.prepare("UPDATE ArtistMetadata SET type = 'Group', disambiguation = 'UK band', genres = '[\"Indie Pop\"]' WHERE mbid = 'artist-mbid-100'").run();
    db.prepare("UPDATE Albums SET primary_type = 'Album', secondary_types = '[\"Live\"]' WHERE mbid = 'release-group-mbid-200'").run();
    db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, first_release_date) VALUES ('undated', 'artist-mbid-100', 'Undated', '0001-01-01')").run();
    db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('guest-mbid', 'Guest & Co')").run();
    const credit = db.prepare(`
        INSERT INTO AlbumArtists (release_group_mbid, artist_mbid, ord, credited_name) VALUES ('release-group-mbid-200', ?, ?, ?)
    `);
    db.prepare("DELETE FROM AlbumArtists WHERE release_group_mbid = 'release-group-mbid-200'").run();
    credit.run("artist-mbid-100", 0, "The Example Artist");
    credit.run("guest-mbid", 1, "Guest & Co");

    const artistPath = path.join(tempDir, "ids-artist.nfo");
    await metadataFilesModule.saveArtistNfoFile("100", artistPath);
    const artistNfo = fs.readFileSync(artistPath, "utf-8").replace(/\s+</g, "<");
    assert.ok(artistNfo.includes("<type>Group</type><disambiguation>UK band</disambiguation><genre>Indie Pop</genre>"), artistNfo);
    assert.ok(artistNfo.includes("<album><title>Undated</title><musicbrainzreleasegroupid>undated</musicbrainzreleasegroupid></album>"), artistNfo);
    assert.ok(artistNfo.includes("<musicbrainzreleasegroupid>release-group-mbid-200</musicbrainzreleasegroupid></album>"), artistNfo);

    const albumPath = path.join(tempDir, "ids-album.nfo");
    await metadataFilesModule.saveAlbumNfoFile("release-group-mbid-200", albumPath, { releaseGroupMbid: "release-group-mbid-200", releaseMbid: "album-mbid-200" });
    const albumNfo = fs.readFileSync(albumPath, "utf-8").replace(/\s+</g, "<");
    assert.ok(albumNfo.includes("<type>album / live</type>"), albumNfo);
    assert.ok(albumNfo.includes("<albumArtistCredits><artist>The Example Artist</artist><musicBrainzArtistID>artist-mbid-100</musicBrainzArtistID></albumArtistCredits>"
        + "<albumArtistCredits><artist>Guest &amp; Co</artist><musicBrainzArtistID>guest-mbid</musicBrainzArtistID></albumArtistCredits>"), albumNfo);
    assert.doesNotMatch(albumNfo, /<compilation>/);
});

test("a control character in a biography does not break the NFO", async () => {
    seedMusicBrainzMetadata();
    dbModule.db.prepare("UPDATE ArtistMetadata SET overview = ? WHERE mbid = 'artist-mbid-100'").run("Formed\u0000 in\u000b London\nin 2010");
    const artistPath = path.join(tempDir, "control.nfo");
    await metadataFilesModule.saveArtistNfoFile("100", artistPath);
    assert.match(fs.readFileSync(artistPath, "utf-8"), /<biography>Formed in London\nin 2010<\/biography>/);
});

test("lyrics cached for a stereo provider item are shared with a spatial counterpart", async () => {
    dbModule.db.prepare(`
        INSERT INTO ArtistMetadata (id, mbid, name) VALUES (?, ?, ?)`).run(100, "artist-mbid-100", "The Example Artist");

dbModule.db.prepare(`
        INSERT INTO Albums(mbid, artist_mbid, title, first_release_date, primary_type)
        VALUES(?, ?, ?, ?, ?)
    `).run("release-group-mbid-200", "artist-mbid-100", "Example Album", "2024-02-03", "Album");

    dbModule.db.prepare(`
        INSERT INTO AlbumEditions(mbid, release_group_mbid, artist_mbid, title, date, media_count, track_count)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("album-mbid-stereo", "release-group-mbid-200", "artist-mbid-100", "Example Album", "2024-02-03", 1, 1);

    dbModule.db.prepare(`
        INSERT INTO AlbumEditions(mbid, release_group_mbid, artist_mbid, title, date, media_count, track_count)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("album-mbid-spatial", "release-group-mbid-200", "artist-mbid-100", "Example Album", "2024-02-03", 1, 1);

    dbModule.db.prepare(`
        INSERT INTO Recordings(mbid, artist_mbid, title, length_ms)
        VALUES(?, ?, ?, ?)
    `).run("recording-stereo", "artist-mbid-100", "Example Track", 180000);

    dbModule.db.prepare(`
        INSERT INTO Recordings(mbid, artist_mbid, title, length_ms)
        VALUES(?, ?, ?, ?)
    `).run("recording-atmos", "artist-mbid-100", "Example Track", 181000);

    dbModule.db.prepare(`
        INSERT INTO Tracks(mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("track-stereo", "album-mbid-stereo", "recording-stereo", 1, 1, "Example Track", 180000);

    dbModule.db.prepare(`
        INSERT INTO Tracks(mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("track-spatial", "album-mbid-spatial", "recording-atmos", 1, 1, "Example Track", 181000);

    // Each offer reaches its canonical recording through the typed match chain,
    // and its stereo/spatial rendition through the normalized audio-variant
    // boundary (quality is no longer a ProviderItems scalar).
    const stereoIds = seedAcceptedProviderTrackMatch(dbModule.db, {
        provider: "tidal",
        providerEditionId: "stereo-release",
        providerTrackId: "stereo-track",
        releaseMbid: "album-mbid-stereo",
        trackMbid: "track-stereo",
    });
    const spatialIds = seedAcceptedProviderTrackMatch(dbModule.db, {
        provider: "tidal",
        providerEditionId: "spatial-release",
        providerTrackId: "spatial-track",
        releaseMbid: "album-mbid-spatial",
        trackMbid: "track-spatial",
    });
    dbModule.db.prepare(`
        UPDATE ProviderItems SET duration_ms = 180000
        WHERE id = ?
    `).run(stereoIds.providerTrackItemId);
    dbModule.db.prepare(`
        UPDATE ProviderItems SET duration_ms = 181000
        WHERE id = ?
    `).run(spatialIds.providerTrackItemId);
    dbModule.db.prepare(`
        INSERT INTO ProviderItemAudioVariants (
          provider_item_id, variant_key, quality_class, provider_quality_label, availability
        ) VALUES (?, 'lossless', 'lossless', 'LOSSLESS', 'available')
    `).run(stereoIds.providerTrackItemId);
    dbModule.db.prepare(`
        INSERT INTO ProviderItemAudioVariants (
          provider_item_id, variant_key, quality_class, provider_quality_label, availability
        ) VALUES (?, 'atmos', 'spatial', 'DOLBY_ATMOS', 'available')
    `).run(spatialIds.providerTrackItemId);
    const artistMetaId = (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-100'")
        .get() as { id: number }).id;
    dbModule.db.prepare("UPDATE Albums SET artist_metadata_id = ? WHERE mbid = 'release-group-mbid-200'")
        .run(artistMetaId);
    dbModule.db.prepare("UPDATE Recordings SET artist_metadata_id = ? WHERE mbid IN ('recording-stereo', 'recording-atmos')")
        .run(artistMetaId);

    const stereoLyricsPath = path.join(tempDir, "stereo-track.lrc");
    fs.writeFileSync(stereoLyricsPath, "[00:01.00]plain lyric", "utf-8");

    dbModule.db.prepare(`
        INSERT INTO LyricFiles(
            artist_id,
            canonical_artist_mbid, canonical_release_group_mbid, canonical_recording_mbid,
            provider, provider_entity_type, provider_id, library_slot,
            file_path, relative_path, library_root, extension,
            quality, expected_path
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        "100",
        "artist-mbid-100",
        "release-group-mbid-200",
        "recording-stereo",
        "tidal",
        "track",
        "stereo-track",
        "stereo",
        stereoLyricsPath,
        path.basename(stereoLyricsPath),
        tempDir,
        "lrc",
        "LOSSLESS",
        stereoLyricsPath,
    );

    assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderAlbums'").get(), undefined);
    assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderMedia'").get(), undefined);

    const lyrics = await lyricService.getLyricsForProviderMedia("spatial-track");
    assert.equal(lyrics?.subtitles, "[00:01.00]plain lyric");
    assert.equal(lyrics?.matchType, "shared_from_related_recording");

    const linked = dbModule.db.prepare(`
        SELECT relation_type, source_foreign_recording_id, target_foreign_recording_id
        FROM RecordingRelations
        WHERE relation_type = 'same_lyrical_content'
          AND source_foreign_recording_id = 'recording-stereo'
          AND target_foreign_recording_id = 'recording-atmos'
        LIMIT 1
    `).get() as { relation_type?: string; source_foreign_recording_id?: string; target_foreign_recording_id?: string } | undefined;

    assert.equal(linked?.relation_type, "same_lyrical_content");
    assert.equal(linked?.source_foreign_recording_id, "recording-stereo");
    assert.equal(linked?.target_foreign_recording_id, "recording-atmos");
});

test("lyrics fall back across providers for the same canonical recording", async () => {
    seedMusicBrainzMetadata();
    // Apple offer for the SAME canonical recording as the tidal one seeded above,
    // so the lyric lookup can fall back across providers through typed matches.
    seedAcceptedProviderTrackMatch(dbModule.db, {
        provider: "apple-music",
        providerEditionId: "apple-release-200",
        providerTrackId: "apple-track-300",
        releaseMbid: "album-mbid-200",
        trackMbid: "track-mbid-300",
    });

    const providersModule = await import("../providers/index.js");
    const tidal = providersModule.streamingProviderManager.getStreamingProvider("tidal") as any;
    const originalGetLyrics = tidal.getLyrics;
    const requested: string[] = [];
    tidal.getLyrics = async (trackId: string) => {
        requested.push(String(trackId));
        return {
            text: "Provider-neutral plain lyric",
            subtitles: "[00:03.00]Provider-neutral synced lyric",
            provider: "TIDAL fixture",
        };
    };

    try {
        const lyrics = await lyricService.getLyricsForProviderMedia("apple-track-300", "apple-music");
        assert.equal(lyrics?.subtitles, "[00:03.00]Provider-neutral synced lyric");
        assert.equal(lyrics?.provider, "tidal");
        assert.equal(lyrics?.matchType, "shared_from_related_recording");
        assert.deepEqual(requested, ["300"]);
    } finally {
        tidal.getLyrics = originalGetLyrics;
    }
});

test("lyrics lookup scopes equal provider track IDs to the requested provider", async () => {
    seedMusicBrainzMetadata();
    dbModule.db.prepare(`
        INSERT INTO Recordings(mbid, artist_mbid, title, length_ms)
        VALUES('apple-recording-300', 'artist-mbid-100', 'Apple Collision Track', 181000)
    `).run();
    dbModule.db.prepare(`
        INSERT INTO ProviderItems(
      provider, entity_type, provider_id, title, duration_ms
    ) VALUES ('apple-music', 'track', '300', 'Apple Collision Track', 181)
    `).run();

    const appleLyricsPath = path.join(tempDir, "apple-collision.lrc");
    fs.writeFileSync(appleLyricsPath, "[00:02.00]apple provider lyric", "utf-8");
    dbModule.db.prepare(`
        INSERT INTO LyricFiles(
            artist_id, canonical_artist_mbid, canonical_release_group_mbid,
            canonical_recording_mbid, provider, provider_entity_type, provider_id,
            library_slot, file_path, relative_path, library_root, extension,
            quality, expected_path
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        "100",
        "artist-mbid-100",
        "release-group-mbid-200",
        "apple-recording-300",
        "apple-music",
        "track",
        "300",
        "stereo",
        appleLyricsPath,
        path.basename(appleLyricsPath),
        tempDir,
        "lrc",
        "HIRES_LOSSLESS",
        appleLyricsPath,
    );

    const lyrics = await lyricService.getLyricsForProviderMedia("300", "apple-music");
    assert.equal(lyrics?.subtitles, "[00:02.00]apple provider lyric");
    assert.equal(lyrics?.provider, "apple-music");
});

test("timestamp-free legacy lrc content is reused as plain lyrics", async () => {
    seedMusicBrainzMetadata();
    const legacyPath = path.join(tempDir, "legacy-plain.lrc");
    fs.writeFileSync(legacyPath, "Plain lyric without timestamps", "utf8");
    dbModule.db.prepare(`
        INSERT INTO LyricFiles(
            artist_id, canonical_artist_mbid, canonical_release_group_mbid,
            canonical_recording_mbid, provider, provider_entity_type, provider_id,
            library_slot, file_path, relative_path, library_root, extension,
            quality, expected_path
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        "100",
        "artist-mbid-100",
        "release-group-mbid-200",
        "recording-mbid-300",
        "tidal",
        "track",
        "300",
        "stereo",
        legacyPath,
        path.basename(legacyPath),
        tempDir,
        "lrc",
        "LOSSLESS",
        legacyPath,
    );

    const lyrics = await lyricService.getLyricsForProviderMedia("300", "tidal");
    assert.equal(lyrics?.text, "Plain lyric without timestamps");
    assert.equal(lyrics?.subtitles, "");
});

test("album NFO uses the selected canonical release and one exact provider release", async () => {
    seedMusicBrainzMetadata();
    dbModule.db.prepare("UPDATE Albums SET title = ? WHERE mbid = ?")
      .run("Canonical Release Group Title", "release-group-mbid-200");
    dbModule.db.prepare("UPDATE AlbumEditions SET title = ? WHERE mbid = ?")
      .run("Edition-Specific Release Title", "album-mbid-200");

    dbModule.db.prepare(`
        INSERT INTO Recordings(mbid, title)
        VALUES(?, ?)
    `).run("recording-mbid-301", "Second Canonical Track");
    dbModule.db.prepare(`
        INSERT INTO Tracks(mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms)
        VALUES(?, ?, ?, ?, ?, ?, ?)
    `).run("track-mbid-301", "album-mbid-200", "recording-mbid-301", 1, 2, "Second Canonical Track", 120000);
    const albumPath = path.join(tempDir, "composite-album.nfo");
    await metadataFilesModule.saveAlbumNfoFile("release-group-mbid-200", albumPath, {
        releaseGroupMbid: "release-group-mbid-200",
        releaseMbid: "album-mbid-200",
        librarySlot: "stereo",
        provider: "tidal",
        providerAlbumId: "200",
    });
    const albumNfo = fs.readFileSync(albumPath, "utf-8");

    assert.match(albumNfo, /<uniqueid type="tidalAlbum" default="false">200<\/uniqueid>/);
    assert.doesNotMatch(albumNfo, /<uniqueid type="tidalAlbum" default="false">201<\/uniqueid>/);
    assert.match(albumNfo, /<title>Canonical Release Group Title<\/title>/);
    assert.doesNotMatch(albumNfo, /Edition-Specific Release Title/);
    assert.match(albumNfo, /<position>2<\/position>/);
    assert.match(albumNfo, /<uniqueid type="MusicBrainzTrack" default="false">track-mbid-301<\/uniqueid>/);
});

test("a cold static video thumbnail sidecar performs no provider or network access", async () => {
    seedMusicBrainzMetadata();
    const providerModule = await import("../providers/index.js");
    const manager = providerModule.streamingProviderManager as any;
    const originalGetStreamingProvider = manager.getStreamingProvider;
    const originalGetDefaultStreamingProvider = manager.getDefaultStreamingProvider;
    const originalGetDefaultProviderId = manager.getDefaultProviderId;
    const originalFetch = globalThis.fetch;
    let providerCalls = 0;
    let fetchCalls = 0;
    manager.getStreamingProvider = () => {
        providerCalls += 1;
        throw new Error("provider access is forbidden for sidecar sync");
    };
    manager.getDefaultStreamingProvider = () => {
        providerCalls += 1;
        throw new Error("provider access is forbidden for sidecar sync");
    };
    manager.getDefaultProviderId = () => {
        providerCalls += 1;
        throw new Error("provider access is forbidden for sidecar sync");
    };
    globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("network access is forbidden for sidecar sync");
    }) as typeof fetch;

    const outputPath = path.join(tempDir, "video-thumbnail-tests", "cold.jpg");
    try {
        const result = await metadataFilesModule.downloadVideoThumbnail(
            "remote-cover-id",
            "origin",
            outputPath,
            { provider: "tidal", providerId: "400" },
        );
        assert.equal(result, "missing");
        assert.equal(fs.existsSync(outputPath), false);
        assert.equal(providerCalls, 0);
        assert.equal(fetchCalls, 0);
    } finally {
        manager.getStreamingProvider = originalGetStreamingProvider;
        manager.getDefaultStreamingProvider = originalGetDefaultStreamingProvider;
        manager.getDefaultProviderId = originalGetDefaultProviderId;
        globalThis.fetch = originalFetch;
    }
});

test("static video thumbnail sidecars convert the canonical recording's PNG origin to a full-size JPEG", async () => {
    seedMusicBrainzMetadata();
    const recording = dbModule.db.prepare(`
      SELECT id FROM Recordings WHERE mbid = ?
    `).get("video-mbid-400") as { id: number };
    const cachedOrigin = path.join(
        tempDir,
        "media-cover",
        "Videos",
        String(recording.id),
        "cover.png",
    );
    const outputPath = path.join(tempDir, "video-thumbnail-tests", "cached.jpg");
    const { PNG } = await import("pngjs");
    const png = new PNG({ width: 720, height: 600 });png.data.fill(255);
    const expected = PNG.sync.write(png);
    fs.mkdirSync(path.dirname(cachedOrigin), { recursive: true });
    fs.writeFileSync(cachedOrigin, expected);

    assert.equal(
        await metadataFilesModule.downloadVideoThumbnail(
            "remote-cover-id",
            "1080x720",
            outputPath,
            { provider: "tidal", providerId: "400" },
        ),
        "written",
    );
    const jpeg = await import("jpeg-js");
    const decoded = jpeg.decode(fs.readFileSync(outputPath));
    assert.equal(decoded.width,720);assert.equal(decoded.height,600);
    assert.deepEqual(fs.readFileSync(cachedOrigin),expected);
    assert.equal(
        await metadataFilesModule.downloadVideoThumbnail(
            "remote-cover-id",
            "origin",
            outputPath,
            { provider: "tidal", providerId: "400" },
        ),
        "unchanged",
    );
});

test("Bad Blood NFO cannot cross providers when Apple and TIDAL IDs collide", async () => {
    seedMusicBrainzMetadata();
    dbModule.db.prepare("UPDATE Albums SET title = ? WHERE mbid = ?")
        .run("Bad Blood", "release-group-mbid-200");
    dbModule.db.prepare(`
        INSERT INTO ProviderItems(
      provider, entity_type, provider_id, title
    ) VALUES (?, 'release', ?, ?)
    `).run( "apple-music", "1705033078", "Pompeii MMXXIII" );
    dbModule.db.prepare(`
        INSERT INTO ProviderItems(
      provider, entity_type, provider_id, title
    ) VALUES (?, 'release', ?, ?)
    `).run( "apple-music", "1710633308", "Bad Blood X (10th Anniversary Edition)" );
    dbModule.db.prepare(`
        INSERT INTO ProviderItems(
      provider, entity_type, provider_id, title
    ) VALUES (?, 'release', ?, ?)
    `).run( "tidal", "1705033078", "Wrong TIDAL Collision" );
    const nfoPath = path.join(tempDir, "bad-blood.nfo");
    await metadataFilesModule.saveAlbumNfoFile("release-group-mbid-200", nfoPath, {
        releaseGroupMbid: "release-group-mbid-200",
        releaseMbid: "album-mbid-200",
        librarySlot: "stereo",
        provider: "apple-music",
        providerAlbumId: "1705033078",
    });
    const nfo = fs.readFileSync(nfoPath, "utf8");
    assert.match(nfo, /<title>Bad Blood<\/title>/);
    assert.match(nfo, /<uniqueid type="apple-musicAlbum" default="false">1705033078<\/uniqueid>/);
    assert.doesNotMatch(nfo, /<uniqueid type="apple-musicAlbum" default="false">1710633308<\/uniqueid>/);
    assert.doesNotMatch(nfo, /tidalAlbum[^>]*>1705033078/);
    assert.doesNotMatch(nfo, /Wrong TIDAL Collision|Pompeii MMXXIII/);
});

test("downloadAlbumVideoCover resolves artwork through the requested provider", async () => {
    const { streamingProviderManager } = await import("../providers/index.js");
    const outputPath = path.join(tempDir, "animated-cover.mp4");
    const calls: Array<Record<string, unknown>> = [];
    const originalGet = streamingProviderManager.getStreamingProvider.bind(streamingProviderManager);
    const originalDefault = streamingProviderManager.getDefaultStreamingProvider.bind(streamingProviderManager);

    streamingProviderManager.getStreamingProvider = ((id: string) => {
        assert.equal(id, "apple-music");
        return {
            id: "apple-music",
            name: "Apple Music",
            capabilities: {} as any,
            async getArtworkUrl(request: Record<string, unknown>) {
                calls.push(request);
                return "https://example.test/apple-motion.mp4";
            },
        } as any;
    }) as typeof streamingProviderManager.getStreamingProvider;

    streamingProviderManager.getDefaultStreamingProvider = (() => {
        throw new Error("default provider must not be used when provider is explicit");
    }) as typeof streamingProviderManager.getDefaultStreamingProvider;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
        ok: true,
        statusText: "OK",
        async arrayBuffer() {
            return new Uint8Array([0, 0, 0, 0]).buffer;
        },
    })) as unknown as typeof fetch;

    try {
        await metadataFilesModule.downloadAlbumVideoCover(
            "https://example.test/apple-motion.mp4",
            "origin",
            outputPath,
            { provider: "apple-music", providerAlbumId: "1440904699" },
        );
        assert.equal(calls.length, 1);
        assert.equal(calls[0].entityType, "albumVideoCover");
        assert.equal(calls[0].imageId, "https://example.test/apple-motion.mp4");
        assert.equal(calls[0].providerId, "1440904699");
        assert.equal(fs.existsSync(outputPath), true);
    } finally {
        streamingProviderManager.getStreamingProvider = originalGet;
        streamingProviderManager.getDefaultStreamingProvider = originalDefault;
        globalThis.fetch = originalFetch;
        try {
            fs.unlinkSync(outputPath);
        } catch {
            // ignore
        }
    }
});

test("a video without its own MusicBrainz ID keeps the provider's, and the album is the studio album of its song", () => {
    seedMusicBrainzMetadata();
    const { db } = dbModule;
    db.prepare("UPDATE Recordings SET mbid = NULL, metadata_status = 'provider_catalog' WHERE mbid = 'video-mbid-400'").run();
    // An older compilation with the same song.
    db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type, secondary_types) VALUES ('hits-group', 'artist-mbid-100', 'Hits', 'Album', '[\"Compilation\"]')").run();
    db.prepare(`INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, date)
        SELECT 'hits-release', id, mbid, artist_mbid, title, '1990-01-01' FROM Albums WHERE mbid = 'hits-group'`).run();
    db.prepare(`INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_id, recording_mbid, medium_position, position, title)
        SELECT 'hits-track', 'hits-release', release.id, recording.id, recording.mbid, 1, 1, 'Example Track'
        FROM AlbumEditions release, Recordings recording WHERE release.mbid = 'hits-release' AND recording.mbid = 'recording-mbid-300'`).run();

    const nfoPath = path.join(tempDir, "video-only.nfo");
    metadataFilesModule.saveVideoNfoFile("tidal", "400", nfoPath);
    const nfo = fs.readFileSync(nfoPath, "utf-8");
    assert.match(nfo, /<uniqueid type="tidalVideo" default="true">400<\/uniqueid>/);
    assert.doesNotMatch(nfo, /MusicBrainzRecording/);
    assert.match(nfo, /<premiered>2024-02-03<\/premiered>/);
    assert.match(nfo, /<musicbrainzalbumid>album-mbid-200<\/musicbrainzalbumid>/);
    assert.throws(() => metadataFilesModule.saveVideoNfoFile("tidal", "unknown", nfoPath), /not in the catalogue/);
});

test("video NFO prefers canonical RecordingArtistCredits over stale Recordings.credits JSON", () => {
    seedMusicBrainzMetadata();
    const { db } = dbModule;
    const videoRec = db.prepare("SELECT id FROM Recordings WHERE mbid = 'video-mbid-400'").get() as { id: number };
    const main = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('nfo-main-mbid', 'Canonical Main') RETURNING id").get() as { id: number };
    const guest = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('nfo-guest-mbid', 'Canonical Guest') RETURNING id").get() as { id: number };
    db.prepare("UPDATE Recordings SET credits = ? WHERE id = ?")
        .run(JSON.stringify([{ name: "Stale Provider Artist" }]), videoRec.id);
    db.prepare(`INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase)
        VALUES (?, ?, 0, 'Canonical Main', ' & '), (?, ?, 1, 'Canonical Guest', '')`)
        .run(videoRec.id, main.id, videoRec.id, guest.id);

    const nfoPath = path.join(tempDir, "video-canonical-credits.nfo");
    metadataFilesModule.saveVideoNfoFile("tidal", "400", nfoPath);
    const nfo = fs.readFileSync(nfoPath, "utf-8");
    assert.match(nfo, /<artist>Canonical Main<\/artist>/);
    assert.match(nfo, /<artist>Canonical Guest<\/artist>/);
    assert.doesNotMatch(nfo, /Stale Provider Artist/);
});

test("saveArtistNfoFile preserves the existing NFO and cleans up temp files on mid-write failure", async () => {
    seedMusicBrainzMetadata();
    const artistPath = path.join(tempDir, "atomic-artist.nfo");
    const originalContent = "<artist><title>Existing</title></artist>\n";
    fs.writeFileSync(artistPath, originalContent, "utf8");

    const originalWriteSync = fs.writeSync;
    const originalFsyncSync = fs.fsyncSync;
    let fsynced = false;
    try {
        fs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
            originalWriteSync(fd, buffer, offset as number, Math.min(8, length ?? 0), position as number | null);
            throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
        }) as unknown as typeof fs.writeSync;
        await assert.rejects(() => metadataFilesModule.saveArtistNfoFile("100", artistPath), /ENOSPC/);
        assert.equal(fs.readFileSync(artistPath, "utf8"), originalContent);
        assert.deepEqual(fs.readdirSync(tempDir).filter((name) => name.startsWith(".discogenius-")), []);

        fs.writeSync = originalWriteSync;
        fs.fsyncSync = ((fd: number) => {
            fsynced = true;
            return originalFsyncSync(fd);
        }) as typeof fs.fsyncSync;
        assert.equal(await metadataFilesModule.saveArtistNfoFile("100", artistPath), true);
        assert.equal(fsynced, true);
        assert.match(fs.readFileSync(artistPath, "utf8"), /The Example Artist/);
        assert.deepEqual(fs.readdirSync(tempDir).filter((name) => name.startsWith(".discogenius-")), []);
    } finally {
        fs.writeSync = originalWriteSync;
        fs.fsyncSync = originalFsyncSync;
    }
});

test("downloadAlbumVideoCover HLS failure preserves existing cover and leaves no temp file", async () => {
    const { streamingProviderManager } = await import("../providers/index.js");
    const outputPath = path.join(tempDir, "hls-cover.mp4");
    fs.writeFileSync(outputPath, "existing-mp4-bytes");
    const originalGet = streamingProviderManager.getStreamingProvider.bind(streamingProviderManager);
    streamingProviderManager.getStreamingProvider = ((id: string) => ({
        id,
        name: "Apple Music",
        capabilities: {} as any,
        async getArtworkUrl() {
            return "https://example.invalid/nonexistent.m3u8";
        },
    }) as any) as typeof streamingProviderManager.getStreamingProvider;
    try {
        await metadataFilesModule.downloadAlbumVideoCover(
            "hls-id",
            "origin",
            outputPath,
            { provider: "apple-music", providerAlbumId: "1" },
        );
        assert.equal(fs.readFileSync(outputPath, "utf8"), "existing-mp4-bytes");
        assert.equal(fs.existsSync(`${outputPath}.partial.mp4`), false);
        assert.deepEqual(fs.readdirSync(tempDir).filter((name) => name.startsWith(".discogenius-")), []);
    } finally {
        streamingProviderManager.getStreamingProvider = originalGet;
    }
});
