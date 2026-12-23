import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mb-video-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.musicbrainz-video.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let videoService: typeof import("./musicbrainz-video-service.js");
let originalFetch: typeof globalThis.fetch;

before(async () => {
  originalFetch = globalThis.fetch;
  dbModule = await import("../../database.js");
  videoService = await import("./musicbrainz-video-service.js");
  dbModule.initDatabase();
});

/** MusicBrainz with these recordings: a search answers without relations, as the real one does. */
function serveRecordings(recordings: Array<{ id: string; video: boolean } & Record<string, unknown>>): string[] {
  const requests: string[] = [];
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const looked = /\/recording\/(.+)/.exec(url.pathname)?.[1];
    const videos = recordings.filter(({ video }) => video).map(({ relations: _, ...found }) => found);
    requests.push(looked ? "lookup" : url.searchParams.has("query") ? "search" : "browse");
    const body = looked ? recordings.find(({ id }) => id === looked)
      : url.searchParams.has("query") ? { count: videos.length, recordings: videos.slice(offset, offset + 100) }
        : { "recording-count": recordings.length, recordings: recordings.slice(offset, offset + 100) };
    return new Response(JSON.stringify(body));
  }) as typeof globalThis.fetch;
  return requests;
}

function emptyCatalogue(artistMbid: string, name: string): void {
  for (const table of ["RecordingRelations", "ProviderItems", "Recordings", "LibraryArtists", "ArtistMetadata"]) {
    dbModule.db.prepare(`DELETE FROM ${table}`).run();
  }
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, name);
}

after(() => {
  globalThis.fetch = originalFetch;
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("syncMusicBrainzVideosForArtist upserts relation artists before recording rows", async () => {
  emptyCatalogue("artist-mbid-1", "Root Artist");

  serveRecordings([
    {
      id: "video-recording-mbid-1",
      title: "Video Recording",
      video: true,
      length: 180000,
      "artist-credit": [
        { name: "Root Artist", artist: { id: "artist-mbid-1", name: "Root Artist" } },
      ],
      relations: [
        {
          type: "music video",
          "type-id": "music-video-type-id",
          recording: {
            id: "audio-recording-mbid-1",
            title: "Audio Recording",
            video: false,
            length: 178000,
            "artist-credit": [
              { name: "Related Artist", artist: { id: "related-artist-mbid-1", name: "Related Artist" } },
            ],
          },
        },
      ],
    },
  ]);

  const synced = await videoService.syncMusicBrainzVideosForArtist("artist-mbid-1");

  assert.equal(synced, 1);
  const relatedArtist = dbModule.db.prepare(`
    SELECT mbid, name
    FROM ArtistMetadata
    WHERE mbid = ?
  `).get("related-artist-mbid-1") as { mbid: string; name: string } | undefined;
  assert.deepEqual(relatedArtist, {
    mbid: "related-artist-mbid-1",
    name: "Related Artist",
  });

  const relation = dbModule.db.prepare(`
    SELECT source_recording_id, target_recording_id, source_foreign_recording_id, target_foreign_recording_id, relation_type
    FROM RecordingRelations
    WHERE source_foreign_recording_id = ?
      AND target_foreign_recording_id = ?
  `).get("video-recording-mbid-1", "audio-recording-mbid-1") as
    { source_recording_id: number | null; target_recording_id: number | null; source_foreign_recording_id: string; target_foreign_recording_id: string; relation_type: string } | undefined;
  assert.ok(relation);
  assert.equal(relation.source_foreign_recording_id, "video-recording-mbid-1");
  assert.equal(relation.target_foreign_recording_id, "audio-recording-mbid-1");
  assert.equal(relation.relation_type, "music_video_for");
  assert.ok(relation.source_recording_id, "relation should link to the local video recording row");
  assert.ok(relation.target_recording_id, "relation should link to the local audio recording row");

  const videoRecording = dbModule.db.prepare(`
    SELECT artist_mbid, artist_metadata_id
    FROM Recordings
    WHERE mbid = ?
  `).get("video-recording-mbid-1") as { artist_mbid: string | null; artist_metadata_id: number | null } | undefined;
  assert.ok(videoRecording);
  assert.equal(videoRecording.artist_mbid, "artist-mbid-1");
  assert.ok(videoRecording.artist_metadata_id, "video recording should link to local artist metadata");

  const resynced = await videoService.syncMusicBrainzVideosForArtist("artist-mbid-1");
  assert.equal(resynced, 1);
  assert.equal(
    (dbModule.db.prepare("SELECT COUNT(*) AS count FROM Recordings").get() as { count: number }).count,
    2,
    "a second sync should update canonical recordings rather than duplicate them",
  );
});

test("syncMusicBrainzVideosForArtist creates youtube-music offers from free-streaming url-rels", async () => {
  emptyCatalogue("artist-mbid-yt", "URL Artist");

  serveRecordings([
    {
      id: "video-recording-mbid-yt",
      title: "Tears Dry on Their Own",
      disambiguation: "Watch Listen Tell session",
      video: true,
      length: 196000,
      "artist-credit": [
        { name: "URL Artist", artist: { id: "artist-mbid-yt", name: "URL Artist" } },
      ],
      relations: [
        {
          type: "free streaming",
          url: { resource: "https://www.youtube.com/watch?v=a1xFsoRYrds", id: "url-mbid-1" },
        },
      ],
    },
  ]);

  // A prior public YouTube discovery must not suppress MusicBrainz enrichment.
  dbModule.db.prepare(`INSERT INTO Recordings (artist_mbid, title, is_video, youtube_video_id, metadata_status)
    VALUES ('artist-mbid-yt', 'Tears Dry on Their Own', 1, 'a1xFsoRYrds', 'youtube')`).run();
  const synced = await videoService.syncMusicBrainzVideosForArtist("artist-mbid-yt");
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS n FROM Recordings WHERE is_video = 1").get() as { n: number }).n, 1);
  assert.equal(synced, 1);

  const recording = dbModule.db.prepare(`
    SELECT id, disambiguation, youtube_video_id AS yt
    FROM Recordings WHERE mbid = ?
  `).get("video-recording-mbid-yt") as {
    id: number;
    disambiguation: string | null;
    yt: string | null;
  } | undefined;
  assert.ok(recording);
  assert.equal(recording.disambiguation, "Watch Listen Tell session");
  assert.equal(recording.yt, "a1xFsoRYrds");

  const offer = dbModule.db.prepare(`
    SELECT item.provider, item.provider_id, match.recording_id,
           recording.mbid AS recording_mbid, match.method AS match_method,
           match.confidence AS match_confidence, item.provider_url
    FROM ProviderItems item
    JOIN ProviderVideoMatches match
      ON match.provider_video_item_id = item.id
     AND match.match_state = 'accepted'
    JOIN Recordings recording ON recording.id = match.recording_id
    WHERE item.entity_type = 'video' AND item.provider_id = ?
  `).get("a1xFsoRYrds") as {
    provider: string;
    provider_id: string;
    recording_id: number;
    recording_mbid: string;
    match_method: string;
    match_confidence: number;
    provider_url: string;
  } | undefined;

  assert.ok(offer, "MB free-streaming YouTube URL must become a video offer");
  assert.equal(offer.provider, "youtube-music");
  assert.equal(offer.recording_id, recording.id);
  assert.equal(offer.recording_mbid, "video-recording-mbid-yt");
  assert.equal(offer.match_method, "musicbrainz-recording-url");
  assert.equal(offer.match_confidence, 0.98);
  assert.equal(offer.provider_url, "https://www.youtube.com/watch?v=a1xFsoRYrds");
});

const credit = [{ name: "Queen", artist: { id: "queen", name: "Queen" } }];
const storedVideos = () => dbModule.db.prepare("SELECT mbid FROM Recordings WHERE is_video = 1 ORDER BY mbid").pluck().all();

test("a later refresh asks details only of new videos, not of every recording again", async () => {
  emptyCatalogue("queen", "Queen");
  const songs = Array.from({ length: 250 }, (_, index) => ({ id: `song-${index}`, video: false, title: "Song", "artist-credit": credit }));
  const videos = Array.from({ length: 12 }, (_, index) => ({
    id: `video-${index}`, video: true, title: "Video", "artist-credit": credit, "first-release-date": "1975-11-21",
    relations: [{ type: "music video", recording: songs[index] }],
  }));

  const first = serveRecordings([...songs, ...videos]);
  assert.equal(await videoService.syncMusicBrainzVideosForArtist("queen"), 12);
  assert.deepEqual(first, ["search", "browse", "browse", "browse"]);
  assert.equal(storedVideos().length, 12);
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM RecordingRelations").pluck().get(), 12);
  assert.equal(dbModule.db.prepare("SELECT release_date FROM Recordings WHERE mbid = 'video-0'").pluck().get(), "1975-11-21");

  const second = serveRecordings([...songs, ...videos, { ...videos[0], id: "video-new" }]);
  assert.equal(await videoService.syncMusicBrainzVideosForArtist("queen"), 13);
  assert.deepEqual(second, ["search", "lookup"]);
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM RecordingRelations").pluck().get(), 13);
});

test("a video that only an album refresh stored still gets its relations", async () => {
  emptyCatalogue("queen", "Queen");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, is_video, artist_mbid) VALUES ('video-1', 'Video', 1, 'queen')").run();
  serveRecordings([{
    id: "video-1", video: true, title: "Video", "artist-credit": credit,
    relations: [{ type: "music video", recording: { id: "song-1", video: false, title: "Song", "artist-credit": credit } }],
  }]);
  await videoService.syncMusicBrainzVideosForArtist("queen");
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM RecordingRelations").pluck().get(), 1);
});
