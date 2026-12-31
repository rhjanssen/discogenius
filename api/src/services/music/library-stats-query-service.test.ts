import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { resetActiveSchemaRows } from "../../test-support/active-schema-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-library-stats-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let libraryStatsModule: typeof import("./library-stats-query-service.js");
let appEventsModule: typeof import("../commands/app-events.js");
let writeMutexModule: typeof import("../../database/sqlite-write-mutex.js");

type ArtistFixture = {
  id: string;
  mbid: string;
  metadataId: number;
  managedArtistId: number;
};

type AlbumFixture = {
  releaseGroupId: number;
  releaseGroupMbid: string;
  editionId: number;
  editionMbid: string;
  tracks: Array<{ id: number; mbid: string; recordingId: number; recordingMbid: string }>;
};

type LibraryFixture = {
  id: number;
  rootPath: string;
};

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  libraryStatsModule = await import("./library-stats-query-service.js");
  appEventsModule = await import("../commands/app-events.js");
  writeMutexModule = await import("../../database/sqlite-write-mutex.js");
});

beforeEach(async () => {
  await (libraryStatsModule.LibraryStatsQueryService as unknown as { pending: Promise<unknown> | null }).pending;
  resetActiveSchemaRows(dbModule.db);
  dbModule.db.prepare("DELETE FROM ArtistStatistics").run();
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1").run();
  writeMutexModule.resetSqliteWriteGateContentionForTests();
  libraryStatsModule.LibraryStatsQueryService.clearCache();
});

after(async () => {
  await (libraryStatsModule.LibraryStatsQueryService as unknown as { pending: Promise<unknown> | null }).pending;
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("cold statistics requests read directly and populate the shared cache", async () => {
  const first = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  const second = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.equal(first, second, "subsequent requests reuse the cached snapshot");
  assert.equal(first.artists.monitored, 0);
  assert.deepEqual(first.files, { total: 0, totalSizeBytes: 0 });
});

test("a count that took a minute on a slow disk is not repeated within ten minutes", async (t) => {
  const service = libraryStatsModule.LibraryStatsQueryService;
  const settled = async () => {
    const shown = await service.getSnapshot();
    await (service as unknown as { pending: Promise<unknown> | null }).pending;
    return shown;
  };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const counting = service.getSnapshot();
  now += 60_000;
  const first = await counting;
  service.invalidateCache();

  now += 9 * 60_000;
  await settled();
  assert.equal(await settled(), first);

  now += 60_000;
  await settled();
  assert.notEqual(await settled(), first);
});

function getLibrary(name: "Stereo" | "Spatial" | "Video"): LibraryFixture {
  const row = dbModule.db.prepare(`
    SELECT id, root_path AS rootPath
    FROM Libraries
    WHERE name = ?
  `).get(name) as LibraryFixture | undefined;
  assert.ok(row, `default ${name} library exists`);
  return row;
}

function seedArtist(key: string): ArtistFixture {
  const mbid = `artist-${key}`;
  const metadata = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES (?, ?)
    RETURNING id
  `).get(mbid, `Artist ${key}`) as { id: number };

  return {
    id: mbid,
    mbid,
    metadataId: metadata.id,
    managedArtistId: metadata.id,
  };
}

function monitorArtist(artist: ArtistFixture, library: LibraryFixture): void {
  dbModule.db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy)
    VALUES (?, ?, 'all')
  `).run(library.id, artist.metadataId);
}

function seedAlbum(
  key: string,
  artist: ArtistFixture,
  trackCount: number,
): AlbumFixture {
  const releaseGroupMbid = `album-${key}`;
  const releaseGroup = dbModule.db.prepare(`
    INSERT INTO Albums (
      foreign_album_id, mbid, artist_metadata_id, artist_mbid, title
    ) VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    releaseGroupMbid,
    releaseGroupMbid,
    artist.metadataId,
    artist.mbid,
    `Album ${key}`,
  ) as { id: number };

  const editionMbid = `edition-${key}`;
  const edition = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      foreign_release_id, mbid, release_group_id, release_group_mbid,
      artist_metadata_id, artist_mbid, title, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    editionMbid,
    editionMbid,
    releaseGroup.id,
    releaseGroupMbid,
    artist.metadataId,
    artist.mbid,
    `Edition ${key}`,
    trackCount,
  ) as { id: number };

  const tracks: AlbumFixture["tracks"] = [];
  for (let position = 1; position <= trackCount; position++) {
    const recordingMbid = `recording-${key}-${position}`;
    const recording = dbModule.db.prepare(`
      INSERT INTO Recordings (
        foreign_recording_id, mbid, artist_metadata_id, artist_mbid,
        title, is_video, metadata_status
      ) VALUES (?, ?, ?, ?, ?, 0, 'musicbrainz')
      RETURNING id
    `).get(
      recordingMbid,
      recordingMbid,
      artist.metadataId,
      artist.mbid,
      `Track ${position}`,
    ) as { id: number };

    const trackMbid = `track-${key}-${position}`;
    const track = dbModule.db.prepare(`
      INSERT INTO Tracks (
        foreign_track_id, mbid, album_edition_id, release_mbid,
        recording_id, recording_mbid, medium_position, position, title
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      RETURNING id
    `).get(
      trackMbid,
      trackMbid,
      edition.id,
      editionMbid,
      recording.id,
      recordingMbid,
      position,
      `Track ${position}`,
    ) as { id: number };

    tracks.push({
      id: track.id,
      mbid: trackMbid,
      recordingId: recording.id,
      recordingMbid,
    });
  }

  return {
    releaseGroupId: releaseGroup.id,
    releaseGroupMbid,
    editionId: edition.id,
    editionMbid,
    tracks,
  };
}

function monitorAlbum(album: AlbumFixture, library: LibraryFixture): void {
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, curation_version
    ) VALUES (?, ?, 'auto', 1)
  `).run(library.id, album.releaseGroupId);
  dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, representative, curation_version
    ) VALUES (?, ?, 'auto', 1, 1)
  `).run(library.id, album.editionId);
}

function addAudioFile(
  artist: ArtistFixture,
  album: AlbumFixture,
  trackIndex: number,
  library: LibraryFixture,
  suffix: string,
): void {
  const track = album.tracks[trackIndex];
  assert.ok(track);
  const relativePath = `${artist.mbid}/${album.releaseGroupMbid}/${track.mbid}-${suffix}.flac`;
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid,
      canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
      release_group_id, album_edition_id, track_id, recording_id,
      library_slot, library_id, file_path, relative_path, library_root,
      filename, extension, file_type, file_class, quality, file_size
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'flac',
      'track', 'audio', 'LOSSLESS', 100)
  `).run(
    artist.metadataId,
    artist.mbid,
    album.releaseGroupMbid,
    album.editionMbid,
    track.mbid,
    track.recordingMbid,
    album.releaseGroupId,
    album.editionId,
    track.id,
    track.recordingId,
    library.id === getLibrary("Spatial").id ? "spatial" : "stereo",
    library.id,
    path.join(library.rootPath, relativePath),
    relativePath,
    library.rootPath,
    path.basename(relativePath),
  );
}

function seedVideo(
  key: string,
  artist: ArtistFixture,
): { id: number; mbid: string } {
  const mbid = `video-${key}`;
  const row = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid,
      title, is_video, metadata_status
    ) VALUES (?, ?, ?, ?, ?, 1, 'musicbrainz')
    RETURNING id
  `).get(mbid, mbid, artist.metadataId, artist.mbid, `Video ${key}`) as { id: number };
  return { id: row.id, mbid };
}

function selectVideo(recordingId: number, library: LibraryFixture): void {
  dbModule.db.prepare(`
    INSERT INTO LibraryVideos (
      library_id, video_recording_id, selection_mode, placement_mode, reason
    ) VALUES (?, ?, 'auto', 'separated', 'stats fixture')
  `).run(library.id, recordingId);
}

function addVideoFile(
  artist: ArtistFixture,
  video: { id: number; mbid: string },
  library: LibraryFixture,
  suffix: string,
): void {
  const relativePath = `${artist.mbid}/${video.mbid}-${suffix}.mp4`;
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_recording_mbid,
      recording_id, library_slot, library_id, file_path, relative_path,
      library_root, filename, extension, file_type, file_class, quality, file_size
    ) VALUES (?, ?, ?, ?, 'video', ?, ?, ?, ?, ?, 'mp4',
      'video', 'video', 'FHD', 200)
  `).run(
    artist.metadataId,
    artist.mbid,
    video.mbid,
    video.id,
    library.id,
    path.join(library.rootPath, relativePath),
    relativePath,
    library.rootPath,
    path.basename(relativePath),
  );
}

test("global stats deduplicate collaborations and require every selected Library track occurrence", async () => {
  const stereo = getLibrary("Stereo");
  const spatial = getLibrary("Spatial");
  const firstArtist = seedArtist("one");
  const collaborator = seedArtist("two");
  monitorArtist(firstArtist, stereo);
  monitorArtist(firstArtist, spatial);
  monitorArtist(collaborator, stereo);

  const album = seedAlbum("shared", firstArtist, 2);
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (
      artist_metadata_id, artist_mbid, release_group_id,
      release_group_mbid, relationship
    ) VALUES (?, ?, ?, ?, 'release_credit')
  `).run(
    collaborator.metadataId,
    collaborator.mbid,
    album.releaseGroupId,
    album.releaseGroupMbid,
  );
  monitorAlbum(album, stereo);

  // These per-Artist projections deliberately describe the same shared Album
  // twice. Whole-library stats must not sum them.
  const insertProjection = dbModule.db.prepare(`
    INSERT INTO ArtistStatistics (
      library_id, artist_metadata_id, artist_mbid, album_count, monitored_album_count,
      downloaded_album_count, track_count, monitored_track_count,
      track_file_count
    ) VALUES (?, ?, ?, 1, 1, 99, 2, 2, 99)
  `);
  insertProjection.run(stereo.id, firstArtist.metadataId, firstArtist.mbid);
  insertProjection.run(stereo.id, collaborator.metadataId, collaborator.mbid);

  let snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.deepEqual(snapshot.artists, { monitored: 2, downloaded: 0 });
  assert.deepEqual(snapshot.albums, { monitored: 1, downloaded: 0 });
  assert.deepEqual(snapshot.tracks, { monitored: 2, downloaded: 0 });

  addAudioFile(firstArtist, album, 0, stereo, "first");
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.deepEqual(snapshot.albums, { monitored: 1, downloaded: 0 });
  assert.deepEqual(snapshot.tracks, { monitored: 2, downloaded: 1 });
  assert.equal(snapshot.artists.downloaded, 1);

  addAudioFile(firstArtist, album, 1, stereo, "second");
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.equal(snapshot.albums.downloaded, 1);
  assert.equal(snapshot.tracks.downloaded, 2);
  assert.equal(snapshot.artists.downloaded, 1);

  // Selecting the same canonical Edition into Spatial creates additional
  // completion requirements but never additional dashboard entities.
  monitorAlbum(album, spatial);
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.deepEqual(snapshot.albums, { monitored: 1, downloaded: 0 });
  assert.deepEqual(snapshot.tracks, { monitored: 2, downloaded: 0 });

  addAudioFile(firstArtist, album, 0, spatial, "first");
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.equal(snapshot.albums.downloaded, 0);
  assert.equal(snapshot.tracks.downloaded, 1);

  addAudioFile(firstArtist, album, 1, spatial, "second");
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.deepEqual(snapshot.albums, { monitored: 1, downloaded: 1 });
  assert.deepEqual(snapshot.tracks, { monitored: 2, downloaded: 2 });
  assert.deepEqual(snapshot.artists, { monitored: 2, downloaded: 1 });
});

test("video downloaded stats count selected canonical videos, not physical files", async () => {
  const videoLibrary = getLibrary("Video");
  const artist = seedArtist("video");
  monitorArtist(artist, videoLibrary);
  const selected = seedVideo("selected", artist);
  const unselected = seedVideo("unselected", artist);
  selectVideo(selected.id, videoLibrary);

  addVideoFile(artist, selected, videoLibrary, "first-copy");
  addVideoFile(artist, selected, videoLibrary, "duplicate-copy");
  addVideoFile(artist, unselected, videoLibrary, "unselected-file");

  let snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.deepEqual(snapshot.videos, { monitored: 1, downloaded: 1 });
  assert.deepEqual(snapshot.artists, { monitored: 1, downloaded: 0 });
  assert.deepEqual(snapshot.files, { total: 3, totalSizeBytes: 600 });

  dbModule.db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(videoLibrary.id);
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.deepEqual(snapshot.videos, { monitored: 0, downloaded: 0 });
  assert.deepEqual(snapshot.artists, { monitored: 0, downloaded: 0 });
  assert.deepEqual(snapshot.files, { total: 3, totalSizeBytes: 600 });
});

test("disabled audio Libraries do not contribute monitoring or completion", async () => {
  const stereo = getLibrary("Stereo");
  const artist = seedArtist("disabled");
  monitorArtist(artist, stereo);
  const album = seedAlbum("disabled", artist, 1);
  monitorAlbum(album, stereo);
  addAudioFile(artist, album, 0, stereo, "only");

  dbModule.db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(stereo.id);
  const snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();

  assert.deepEqual(snapshot.artists, { monitored: 0, downloaded: 0 });
  assert.deepEqual(snapshot.albums, { monitored: 0, downloaded: 0 });
  assert.deepEqual(snapshot.tracks, { monitored: 0, downloaded: 0 });
  assert.deepEqual(snapshot.files, { total: 1, totalSizeBytes: 100 });
});

test("mutation bursts keep a warm statistics response while one worker refreshes it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const initial = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.equal(initial.artists.monitored, 0);

  monitorArtist(seedArtist("cached"), getLibrary("Stereo"));
  const cached = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.equal(cached, initial);
  assert.equal(cached.artists.monitored, 0);

  appEventsModule.appEvents.emit(appEventsModule.AppEvent.ARTIST_REFRESH_COMPLETE, {
    artistId: "artist-cached",
    artistName: "Artist cached",
    scanLibrary: false,
    metadataChanged: true,
    isNewArtist: true,
    trigger: 0,
    priority: 0,
  });
  const service = libraryStatsModule.LibraryStatsQueryService;
  const internals = service as unknown as { pending: Promise<unknown> | null };
  // No await before the last request: the refresh must still be running.
  const burst = [service.getSnapshot()];
  const pending = internals.pending;
  assert.ok(pending, "invalidation starts a background refresh");
  for (let index = 0; index < 100; index++) {
    appEventsModule.appEvents.emit(appEventsModule.AppEvent.FILE_ADDED, {});
    burst.push(service.getSnapshot());
    assert.equal(internals.pending, pending, "a file-event burst shares one read");
  }
  for (const snapshot of await Promise.all(burst)) {
    assert.equal(snapshot, initial, "mutations do not block HTTP on a catalogue recount");
  }
  await pending;
  const refreshed = await service.getSnapshot();
  assert.notEqual(refreshed, initial);
  assert.equal(refreshed.artists.monitored, 1);
});

test("a count that took long is not repeated right after the next change", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const service = libraryStatsModule.LibraryStatsQueryService;
  const first = service.getSnapshot();
  t.mock.timers.tick(3_000);
  const slow = await first;

  const changeAndAsk = async () => {
    appEventsModule.appEvents.emit(appEventsModule.AppEvent.FILE_ADDED, {});
    await service.getSnapshot();
    await (service as unknown as { pending: Promise<unknown> | null }).pending;
    return service.getSnapshot();
  };
  t.mock.timers.tick(15_000);
  assert.equal(await changeAndAsk(), slow);
  t.mock.timers.tick(6_000);
  assert.notEqual(await changeAndAsk(), slow);
});


test("monitored tracks exclude unresolved and video occurrences while counting each audio edition slot", async () => {
  const artist = seedArtist("counts");
  const album = seedAlbum("counts", artist, 4);
  dbModule.db.prepare("UPDATE Recordings SET is_video = 1 WHERE id = ?").run(album.tracks[1].recordingId);
  // Two edition slots may refer to the same recording and must both count.
  dbModule.db.prepare("UPDATE Tracks SET recording_mbid = ? WHERE id = ?")
    .run(album.tracks[2].recordingMbid, album.tracks[3].id);
  // Catalogue projection triggers backfill recording_id on catalogue writes.
  // Set the deliberately unresolved projection after those writes.
  dbModule.db.prepare("UPDATE Tracks SET recording_id = NULL WHERE id = ?").run(album.tracks[0].id);
  const expected = dbModule.db.prepare(`SELECT COUNT(*) AS count FROM Tracks track
    JOIN Recordings recording ON recording.id = track.recording_id AND recording.is_video = 0`).get() as { count: number };
  assert.equal(expected.count, 2);
  monitorAlbum(album, getLibrary("Stereo"));
  assert.equal((await libraryStatsModule.LibraryStatsQueryService.getSnapshot()).tracks.monitored, expected.count);
});

test("a cold stats snapshot does not acquire the SQLite write mutex", async () => {
  const { getOrCreateSqliteWriteMutexSab, isSqliteWriteMutexHeld } = await import("../../database/sqlite-write-mutex.js");
  const view = new Int32Array(getOrCreateSqliteWriteMutexSab());
  const prevState = Atomics.exchange(view, 0, 999);
  assert.equal(isSqliteWriteMutexHeld(), true, "simulated worker holds the write mutex");
  try {
    const stats = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
    assert.equal(stats.artists.monitored, 0);
  } finally {
    Atomics.store(view, 0, prevState);
  }
});

test("warm stats snapshot skips background recount under sqliteWritePressure() while clearCache still computes immediately", async () => {
  const service = libraryStatsModule.LibraryStatsQueryService;
  const internals = service as unknown as { pending: Promise<unknown> | null };
  const actualNow = Date.now;
  let now = actualNow();
  Date.now = () => now;

  try {
    const warm = await service.getSnapshot();
    assert.equal(warm.artists.monitored, 0);

    monitorArtist(seedArtist("pressure-artist"), getLibrary("Stereo"));
    appEventsModule.appEvents.emit(appEventsModule.AppEvent.FILE_ADDED, {});

    // Simulate a >= 250ms SQLite write hold ending right now -> sqliteWritePressure(now) === true.
    writeMutexModule.withSqliteWriteMutexSync(() => {
      now += 300;
    }, "test:library-stats-pressure");
    assert.equal(writeMutexModule.sqliteWritePressure(now), true);

    const underPressure = await service.getSnapshot();
    assert.equal(underPressure, warm, "warm snapshot must be served under write pressure");
    assert.equal(internals.pending, null, "must not start a background libraryStats read while sqliteWritePressure() is true");

    // Once write pressure eases, the next poll triggers the background refresh and picks up the new count.
    now += writeMutexModule.SQLITE_WRITE_PRESSURE_GRACE_MS + 1_000;
    assert.equal(writeMutexModule.sqliteWritePressure(now), false);
    const staleWhileRefreshing = await service.getSnapshot();
    assert.equal(staleWhileRefreshing, warm);
    assert.ok(internals.pending, "background refresh should resume once write pressure eases");
    await internals.pending;

    const refreshed = await service.getSnapshot();
    assert.notEqual(refreshed, warm);
    assert.equal(refreshed.artists.monitored, 1);

    // Cold-start / clearCache() must still compute immediately even when sqliteWritePressure() is true.
    monitorArtist(seedArtist("pressure-cold"), getLibrary("Stereo"));
    writeMutexModule.withSqliteWriteMutexSync(() => {
      now += 300;
    }, "test:library-stats-pressure-cold");
    assert.equal(writeMutexModule.sqliteWritePressure(now), true);
    service.clearCache();

    const coldUnderPressure = await service.getSnapshot();
    assert.equal(coldUnderPressure.artists.monitored, 2);
  } finally {
    Date.now = actualNow;
    writeMutexModule.resetSqliteWriteGateContentionForTests();
  }
});

test("readLibraryStats keeps exact album and track completion parity across multi-edition, multi-library, and trackless albums", async () => {
  const { readLibraryStats } = await import("./library-stats-reader.js");
  const stereo = getLibrary("Stereo");
  const spatial = getLibrary("Spatial");
  const artist = seedArtist("parity");
  monitorArtist(artist, stereo);
  monitorArtist(artist, spatial);

  // Album 1: two monitored editions in Stereo (2 tracks + 1 track = 3 tracks),
  // plus Edition A also monitored in Spatial.
  const album1 = seedAlbum("parity-a", artist, 2);
  const editionB = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      foreign_release_id, mbid, release_group_id, release_group_mbid,
      artist_metadata_id, artist_mbid, title, track_count
    ) VALUES ('ed-parity-b', 'ed-parity-b', ?, ?, ?, ?, 'Edition B', 1)
    RETURNING id
  `).get(album1.releaseGroupId, album1.releaseGroupMbid, artist.metadataId, artist.mbid) as { id: number };
  const recB = dbModule.db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status)
    VALUES ('rec-parity-b', 'rec-parity-b', ?, ?, 'Bonus', 0, 'musicbrainz')
    RETURNING id
  `).get(artist.metadataId, artist.mbid) as { id: number };
  const trackB = dbModule.db.prepare(`
    INSERT INTO Tracks (foreign_track_id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title)
    VALUES ('trk-parity-b', 'trk-parity-b', ?, 'ed-parity-b', ?, 'rec-parity-b', 1, 1, 'Bonus')
    RETURNING id
  `).get(editionB.id, recB.id) as { id: number };

  monitorAlbum(album1, stereo);
  dbModule.db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version)
    VALUES (?, ?, 'auto', 0, 1)
  `).run(stereo.id, editionB.id);
  monitorAlbum(album1, spatial);

  // Album 2: monitored in Stereo with 1 track, fully downloaded.
  const album2 = seedAlbum("parity-c", artist, 1);
  monitorAlbum(album2, stereo);
  addAudioFile(artist, album2, 0, stereo, "c-0");

  // Album 3: monitored in Stereo with 0 tracks (not downloaded).
  const album3 = seedAlbum("parity-empty", artist, 0);
  monitorAlbum(album3, stereo);

  // Fill Stereo for Album 1 (all 3 tracks), Spatial only track 0 -> Album 1 stays incomplete,
  // 2 of Album 1's 3 tracks are complete (track 0 in both libs + bonus track only in Stereo).
  addAudioFile(artist, album1, 0, stereo, "a-0");
  addAudioFile(artist, album1, 1, stereo, "a-1");
  addAudioFile(artist, album1, 0, spatial, "a-0-sp");
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid,
      canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
      release_group_id, album_edition_id, track_id, recording_id,
      library_slot, library_id, file_path, relative_path, library_root,
      filename, extension, file_type, file_class, quality, file_size
    ) VALUES (?, ?, ?, 'ed-parity-b', 'trk-parity-b', 'rec-parity-b', ?, ?, ?, ?, 'stereo', ?, ?, 'bonus.flac', ?, 'bonus.flac', 'flac', 'track', 'audio', 'LOSSLESS', 100)
  `).run(
    artist.metadataId, artist.mbid, album1.releaseGroupMbid,
    album1.releaseGroupId, editionB.id, trackB.id, recB.id,
    stereo.id, path.join(stereo.rootPath, "bonus.flac"), stereo.rootPath,
  );

  let stats = readLibraryStats(dbModule.db);
  assert.deepEqual(stats.albums, { monitored: 3, downloaded: 1 });
  assert.deepEqual(stats.tracks, { monitored: 4, downloaded: 3 });

  // Completing track 1 in Spatial completes Album 1 as well.
  addAudioFile(artist, album1, 1, spatial, "a-1-sp");
  stats = readLibraryStats(dbModule.db);
  assert.deepEqual(stats.albums, { monitored: 3, downloaded: 2 });
  assert.deepEqual(stats.tracks, { monitored: 4, downloaded: 4 });
});
