import Database from "better-sqlite3";

export interface ScaleFixtureOptions {
  /** Number of TrackFiles rows to generate (default 168_000). */
  trackFiles?: number;
  /** Number of commands rows to generate (default 50_000). */
  commands?: number;
  /** Number of waiting DownloadQueue rows (default 2_000). */
  downloadQueue?: number;
  /** Number of catalog ArtistMetadata rows (default 1_000). */
  artists?: number;
  /** Number of monitored artists in LibraryArtists (default 500). */
  monitoredArtists?: number;
  /** Number of provider artist items in ProviderItems (default 10_000). */
  providerArtists?: number;
  /** Number of unmatched provider artists (default 500). */
  unmatchedProviderArtists?: number;
}

export interface ScaleFixtureSummary {
  artists: number;
  monitoredArtists: number;
  albums: number;
  tracks: number;
  trackFiles: number;
  commands: number;
  downloadQueue: number;
  providerArtists: number;
  unmatchedProviderArtists: number;
  seedMs: number;
}

function fakeMbid(prefix: number, index: number): string {
  const p = prefix.toString(16).padStart(8, "0");
  const hi = Math.floor(index / 0x10000).toString(16).padStart(4, "0");
  const lo = (index % 0x10000).toString(16).padStart(4, "0");
  const tail = index.toString(16).padStart(12, "0");
  return `${p}-${hi}-4${lo.slice(1)}-8${hi.slice(1)}-${tail}`;
}

/**
 * Deterministic seeded generator for the S1 scale fixture (default 168k
 * TrackFiles and 50k commands) on an active-schema SQLite database.
 */
export function seedScaleFixture(
  db: Database.Database,
  options: ScaleFixtureOptions = {},
): ScaleFixtureSummary {
  const startedAt = performance.now();
  const rawDb = db.name && db.name !== ":memory:" ? new Database(db.name) : db;
  const ownsRawDb = rawDb !== db;
  const targetTrackFiles = options.trackFiles ?? 168_000;
  const targetCommands = options.commands ?? 50_000;
  const targetDownloadQueue = options.downloadQueue ?? 2_000;
  const artistCount = options.artists ?? 1_000;
  const monitoredArtistCount = Math.min(options.monitoredArtists ?? 500, artistCount);
  const providerArtistCount = options.providerArtists ?? 10_000;
  const unmatchedProviderArtistCount = Math.min(
    options.unmatchedProviderArtists ?? 500,
    providerArtistCount,
  );

  const stereoLib = rawDb.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const spatialLib = rawDb.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number } | undefined;
  const videoLib = rawDb.prepare("SELECT id FROM Libraries WHERE name = 'Video'").get() as { id: number } | undefined;
  const stereoLibraryId = stereoLib.id;
  const spatialLibraryId = spatialLib?.id ?? stereoLibraryId;
  const videoLibraryId = videoLib?.id ?? stereoLibraryId;

  const tracksPerAlbum = 10;
  const videoFilesCount = Math.min(3_000, Math.floor(targetTrackFiles * 0.02));
  const audioFilesCount = targetTrackFiles - videoFilesCount;
  // ~85% stereo files (1 per track on monitored albums), ~15% spatial files
  const stereoFilesCount = Math.floor(audioFilesCount * 0.85);
  const spatialFilesCount = audioFilesCount - stereoFilesCount;
  const monitoredAlbumCount = Math.max(1, Math.ceil(stereoFilesCount / tracksPerAlbum));
  const unmonitoredAlbumCount = Math.max(1, Math.floor(monitoredAlbumCount * 0.2));
  const totalAlbumCount = monitoredAlbumCount + unmonitoredAlbumCount;
  const totalTracksCount = totalAlbumCount * tracksPerAlbum;

  const prevSync = rawDb.pragma("synchronous", { simple: true });
  const prevFk = rawDb.pragma("foreign_keys", { simple: true });
  rawDb.pragma("synchronous = OFF");
  rawDb.pragma("foreign_keys = OFF");

  let stereoInserted = 0;
  let spatialInserted = 0;

  try {
    rawDb.transaction(() => {
      // 1. ArtistMetadata + LibraryArtists + ArtistStatistics
      const insertArtist = rawDb.prepare(`
        INSERT INTO ArtistMetadata (id, foreign_artist_id, mbid, name, sort_name, popularity, type)
        VALUES (?, ?, ?, ?, ?, ?, 'Group')
      `);
      const insertLibArtist = rawDb.prepare(`
        INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path, metadata_last_checked_at, added_at)
        VALUES (?, ?, 'all', ?, '2026-12-15 10:00:00', '2026-01-01 00:00:00')
      `);
      const insertArtistStats = rawDb.prepare(`
        INSERT INTO ArtistStatistics (
          library_id, artist_metadata_id, artist_mbid,
          album_count, monitored_album_count, downloaded_album_count,
          track_count, monitored_track_count, track_file_count, video_count, size_on_disk
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (let i = 1; i <= artistCount; i++) {
        const mbid = fakeMbid(0x00000001, i);
        const name = `Artist ${String(i).padStart(4, "0")}`;
        insertArtist.run(i, mbid, mbid, name, name, (i * 17) % 100);
        if (i <= monitoredArtistCount) {
          insertLibArtist.run(stereoLibraryId, i, name);
          insertArtistStats.run(
            stereoLibraryId,
            i,
            mbid,
            Math.ceil(totalAlbumCount / artistCount),
            Math.ceil(monitoredAlbumCount / monitoredArtistCount),
            Math.ceil(monitoredAlbumCount / monitoredArtistCount),
            Math.ceil(totalTracksCount / artistCount),
            Math.ceil((monitoredAlbumCount * tracksPerAlbum) / monitoredArtistCount),
            Math.ceil(stereoFilesCount / monitoredArtistCount),
            Math.ceil(videoFilesCount / monitoredArtistCount),
            500_000_000,
          );
        }
      }

      // 2. Albums, AlbumEditions, LibraryAlbums, LibraryEditions
      const insertAlbum = rawDb.prepare(`
        INSERT INTO Albums (id, foreign_album_id, mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date, popularity)
        VALUES (?, ?, ?, ?, ?, ?, 'Album', ?, ?)
      `);
      const insertEdition = rawDb.prepare(`
        INSERT INTO AlbumEditions (id, foreign_release_id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, status, track_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Official', ?)
      `);
      const insertLibAlbum = rawDb.prepare(`
        INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version)
        VALUES (?, ?, 'auto', 1)
      `);
      const insertLibEdition = rawDb.prepare(`
        INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version)
        VALUES (?, ?, 'auto', 1)
      `);

      for (let a = 1; a <= totalAlbumCount; a++) {
        const isMonitored = a <= monitoredAlbumCount;
        const artistId = isMonitored
          ? ((a - 1) % monitoredArtistCount) + 1
          : monitoredArtistCount + ((a - 1) % Math.max(1, artistCount - monitoredArtistCount)) + 1;
        const artistMbid = fakeMbid(0x00000001, artistId);
        const rgMbid = fakeMbid(0x00000002, a);
        const relMbid = fakeMbid(0x00000003, a);
        const year = 1990 + (a % 36);
        const month = String((a % 12) + 1).padStart(2, "0");
        const day = String((a % 28) + 1).padStart(2, "0");
        const title = `Album ${String(a).padStart(5, "0")}`;

        insertAlbum.run(a, rgMbid, rgMbid, artistId, artistMbid, title, `${year}-${month}-${day}`, a % 100);
        insertEdition.run(a, relMbid, relMbid, a, rgMbid, artistId, artistMbid, title, tracksPerAlbum);

        if (isMonitored) {
          insertLibAlbum.run(stereoLibraryId, a);
          insertLibEdition.run(stereoLibraryId, a);
          if (a <= Math.ceil(spatialFilesCount / tracksPerAlbum) && spatialLibraryId !== stereoLibraryId) {
            insertLibAlbum.run(spatialLibraryId, a);
            insertLibEdition.run(spatialLibraryId, a);
          }
        }
      }

      // 3. Recordings, Tracks, TrackFiles (audio)
      const insertRecording = rawDb.prepare(`
        INSERT INTO Recordings (id, foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, popularity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertTrack = rawDb.prepare(`
        INSERT INTO Tracks (id, foreign_track_id, foreign_recording_id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `);
      const insertTrackFile = rawDb.prepare(`
        INSERT INTO TrackFiles (
          artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid,
          canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
          release_group_id, album_edition_id, track_id, recording_id,
          library_slot, library_id, file_path, relative_path, library_root,
          filename, extension, file_size, duration, file_type, file_class, quality, codec
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let trackId = 0;
      for (let a = 1; a <= totalAlbumCount; a++) {
        const isMonitored = a <= monitoredAlbumCount;
        const artistId = isMonitored
          ? ((a - 1) % monitoredArtistCount) + 1
          : monitoredArtistCount + ((a - 1) % Math.max(1, artistCount - monitoredArtistCount)) + 1;
        const artistMbid = fakeMbid(0x00000001, artistId);
        const rgMbid = fakeMbid(0x00000002, a);
        const relMbid = fakeMbid(0x00000003, a);

        for (let pos = 1; pos <= tracksPerAlbum; pos++) {
          trackId++;
          const recMbid = fakeMbid(0x00000004, trackId);
          const trkMbid = fakeMbid(0x00000005, trackId);
          const title = `Track ${trackId}`;
          const lengthMs = 180_000 + ((trackId % 120) * 1000);

          insertRecording.run(trackId, recMbid, recMbid, artistId, artistMbid, title, lengthMs, 0, trackId % 100);
          insertTrack.run(trackId, trkMbid, recMbid, trkMbid, a, relMbid, trackId, recMbid, pos, title, lengthMs);

          if (isMonitored && stereoInserted < stereoFilesCount) {
            stereoInserted++;
            const relPath = `Artist ${artistId}/Album ${a}/0${pos} - ${title}.flac`;
            insertTrackFile.run(
              artistId, artistMbid, rgMbid, relMbid, trkMbid, recMbid,
              a, a, trackId, trackId,
              "stereo", stereoLibraryId, `/music/${relPath}`, relPath, "/music",
              `0${pos} - ${title}.flac`, ".flac", 28_000_000, Math.round(lengthMs / 1000),
              "track", "audio", "LOSSLESS", "flac",
            );
          }

          if (isMonitored && spatialInserted < spatialFilesCount && spatialLibraryId !== stereoLibraryId) {
            spatialInserted++;
            const relPath = `Artist ${artistId}/Album ${a}/0${pos} - ${title}.m4a`;
            insertTrackFile.run(
              artistId, artistMbid, rgMbid, relMbid, trkMbid, recMbid,
              a, a, trackId, trackId,
              "spatial", spatialLibraryId, `/spatial/${relPath}`, relPath, "/spatial",
              `0${pos} - ${title}.m4a`, ".m4a", 35_000_000, Math.round(lengthMs / 1000),
              "track", "audio", "DOLBY_ATMOS", "eac3",
            );
          }
        }
      }

      // 4. Video Recordings, LibraryVideos, video TrackFiles
      const insertLibVideo = rawDb.prepare(`
        INSERT INTO LibraryVideos (library_id, video_recording_id, selection_mode, placement_mode)
        VALUES (?, ?, 'auto', 'separated')
      `);
      for (let v = 1; v <= videoFilesCount; v++) {
        const recId = totalTracksCount + v;
        const artistId = ((v - 1) % monitoredArtistCount) + 1;
        const artistMbid = fakeMbid(0x00000001, artistId);
        const recMbid = fakeMbid(0x00000006, v);
        const title = `Music Video ${v}`;
        insertRecording.run(recId, recMbid, recMbid, artistId, artistMbid, title, 210_000, 1, v % 100);
        insertLibVideo.run(videoLibraryId, recId);
        const relPath = `Artist ${artistId}/${title}.mp4`;
        insertTrackFile.run(
          artistId, artistMbid, null, null, null, recMbid,
          null, null, null, recId,
          "video", videoLibraryId, `/video/${relPath}`, relPath, "/video",
          `${title}.mp4`, ".mp4", 120_000_000, 210,
          "video", "video", "1080P", "h264",
        );
      }

      // 5. ProviderItems (artists) + ProviderArtistMatches
      const insertProviderItem = rawDb.prepare(`
        INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
        VALUES (?, ?, 'artist', ?, ?, 'available')
      `);
      const insertProviderArtistMatch = rawDb.prepare(`
        INSERT INTO ProviderArtistMatches (provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version)
        VALUES (?, ?, 'accepted', 'automatic', 0.99, 'exact', 5)
      `);
      const matchedCount = providerArtistCount - unmatchedProviderArtistCount;
      for (let p = 1; p <= providerArtistCount; p++) {
        const provider = p % 2 === 0 ? "tidal" : "deezer";
        insertProviderItem.run(p, provider, `prov-artist-${p}`, `Provider Artist ${String(p).padStart(5, "0")}`);
        if (p <= matchedCount) {
          insertProviderArtistMatch.run(p, ((p - 1) % artistCount) + 1);
        }
      }

      // 6. Commands (50k history + active) and DownloadQueue
      const insertCommand = rawDb.prepare(`
        INSERT INTO commands (
          id, name, ref_id, payload, status, progress, priority,
          created_at, started_at, completed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      `);
      const insertWaitRow = rawDb.prepare(`
        INSERT INTO DownloadQueue (
          ref_key, media_kind, command_name, provider, provider_id,
          artist_id, album_id, title, artist, quality, slot, payload, queue_order, command_id
        ) VALUES (?, 'album', 'DownloadAlbum', ?, ?, ?, ?, ?, ?, 'LOSSLESS', 'stereo', ?, ?, ?)
      `);

      const nowMs = Date.now();
      const commandTypes = ["DownloadAlbum", "DownloadTrack", "DownloadVideo", "RefreshArtist", "RescanFolders"];
      for (let c = 1; c <= targetCommands; c++) {
        const isActive = c > targetCommands - 2;
        const name = isActive ? "DownloadAlbum" : commandTypes[c % commandTypes.length];
        const status = isActive
          ? "started"
          : (c % 20 === 0 ? "failed" : c % 50 === 0 ? "cancelled" : "completed");
        // Spread completed timestamps across last 30 days, with ~500 in last 24h
        const ageSec = c > targetCommands - 1000
          ? (targetCommands - c) * 60
          : (targetCommands - c) * 50;
        const ts = new Date(nowMs - ageSec * 1000).toISOString().replace("T", " ").slice(0, 19);
        const albumIdx = ((c - 1) % monitoredAlbumCount) + 1;
        const rgMbid = fakeMbid(0x00000002, albumIdx);
        const payload = JSON.stringify({
          provider: c % 2 === 0 ? "tidal" : "deezer",
          providerId: `alb-${c}`,
          type: name === "DownloadVideo" ? "video" : name === "DownloadTrack" ? "track" : "album",
          title: `Album ${albumIdx}`,
          artist: `Artist ${((albumIdx - 1) % monitoredArtistCount) + 1}`,
          albumId: rgMbid,
          releaseGroupMbid: rgMbid,
          libraryId: stereoLibraryId,
          slot: c % 7 === 0 ? "spatial" : "stereo",
          quality: "LOSSLESS",
          downloadState: status === "completed" && c % 30 === 0
            ? { state: "completed", outcome: "completedWithWarning", warningMessage: "1 track missing" }
            : status === "started"
              ? { state: "downloading", progress: 42 }
              : { state: status === "failed" ? "failed" : "completed" },
        });
        insertCommand.run(
          c,
          name,
          `${rgMbid}:stereo`,
          payload,
          status,
          status === "completed" ? 100 : status === "started" ? 42 : 0,
          ts,
          ts,
          isActive ? null : ts,
          ts,
        );
        if (isActive) {
          insertWaitRow.run(
            `${rgMbid}:stereo:active:${c}`,
            "tidal",
            `alb-${c}`,
            fakeMbid(0x00000001, 1),
            rgMbid,
            `Album ${albumIdx}`,
            "Artist 0001",
            payload,
            c,
            c,
          );
        }
      }

      for (let q = 1; q <= targetDownloadQueue; q++) {
        const albumIdx = ((q - 1) % monitoredAlbumCount) + 1;
        const rgMbid = fakeMbid(0x00000002, albumIdx);
        const provider = q % 3 === 0 ? "deezer" : "tidal";
        const payload = JSON.stringify({
          provider,
          providerId: `wait-alb-${q}`,
          type: "album",
          title: `Queued Album ${q}`,
          artist: `Artist ${((albumIdx - 1) % monitoredArtistCount) + 1}`,
          albumId: rgMbid,
          releaseGroupMbid: rgMbid,
          slot: "stereo",
          quality: "LOSSLESS",
        });
        insertWaitRow.run(
          `${rgMbid}:stereo:wait:${q}`,
          provider,
          `wait-alb-${q}`,
          fakeMbid(0x00000001, ((albumIdx - 1) % monitoredArtistCount) + 1),
          rgMbid,
          `Queued Album ${q}`,
          `Artist ${((albumIdx - 1) % monitoredArtistCount) + 1}`,
          payload,
          100_000 + q,
          null,
        );
      }
    })();
  } finally {
    rawDb.pragma(`foreign_keys = ${prevFk}`);
    rawDb.pragma(`synchronous = ${prevSync}`);
    if (ownsRawDb) {
      rawDb.close();
    }
  }

  return {
    artists: artistCount,
    monitoredArtists: monitoredArtistCount,
    albums: totalAlbumCount,
    tracks: totalTracksCount,
    trackFiles: stereoInserted + spatialInserted + videoFilesCount,
    commands: targetCommands,
    downloadQueue: targetDownloadQueue,
    providerArtists: providerArtistCount,
    unmatchedProviderArtists: unmatchedProviderArtistCount,
    seedMs: Math.round(performance.now() - startedAt),
  };
}
