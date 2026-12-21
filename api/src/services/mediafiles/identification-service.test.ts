import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  resetActiveSchemaRows,
} from "../../test-support/active-schema-fixture.js";
import type { IdentifiableFile } from "./identification-service.js";

const { tempDir } = prepareActiveSchemaEnv("identification-service");
const { db, dbModule } = await openActiveSchemaDb();
const { IdentificationService } = await import("./identification-service.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));
beforeEach(() => resetActiveSchemaRows(db));

function seedTrack(editionId: number, edition: string, position: number, title: string): void {
  const recording = `${edition}-recording-${position}`;
  const { lastInsertRowid } = db.prepare("INSERT INTO Recordings (mbid, title, length_ms) VALUES (?, ?, 200000)").run(recording, title);
  db.prepare(`
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, 200000)
  `).run(`${edition}-track-${position}`, editionId, edition, lastInsertRowid, recording, position, title);
}

const files = (names: string[], extra: Partial<IdentifiableFile> = {}): IdentifiableFile[] =>
  names.map((filename, index) => ({ id: index + 1, filename, ...extra }));

test("a disc number in the file name tells two tracks with the same title apart", () => {
  const tracks = [1, 2].flatMap((disc) => ["Intro", "Closer"].map((title, index) => (
    { id: `${disc}-${index + 1}`, title, medium_position: disc, position: index + 1 }
  )));
  const result = IdentificationService.solveAssignments(
    files(["2-01 - Intro.flac", "2-02 - Closer.flac", "1-01 - Intro.flac", "1-02 - Closer.flac"]),
    tracks,
  );
  assert.deepEqual(result.mappedTracks, { 1: "2-1", 2: "2-2", 3: "1-1", 4: "1-2" });
  assert.equal(result.averageCost, 0);
});

test("the disc comes from the file name when only the track number is tagged", () => {
  const tracks = [1, 2].map((disc) => ({ id: `${disc}-1`, title: "Intro", medium_position: disc, position: 1 }));
  const result = IdentificationService.solveAssignments(
    [
      { id: 1, filename: "2-01 - Intro.flac", track_number: 1 },
      { id: 2, filename: "01 - Intro.flac", track_number: 1, disc_number: 1 },
    ],
    tracks,
  );
  assert.deepEqual(result.mappedTracks, { 1: "2-1", 2: "1-1" });
  assert.equal(result.averageCost, 0);
});

test("a number that opens the title is not read as the track number", () => {
  const result = IdentificationService.solveAssignments(
    [{ id: 1, filename: "08 7 Rings.flac", detected_track: "7 Rings" }],
    [{ id: "track-8", title: "7 Rings", medium_position: 1, position: 8 }],
  );
  assert.equal(result.averageCost, 0);

  const tagged = IdentificationService.solveAssignments(
    [{ id: 1, filename: "07-7 Rings.flac", detected_track: "7 Rings", track_number: 7 }],
    [{ id: "track-7", title: "7 Rings", medium_position: 1, position: 7 }],
  );
  assert.equal(tagged.averageCost, 0);
});

test("the edition that fits the files is chosen over a larger one", async () => {
  const album = "22222222-2222-4222-8222-222222222222";
  const artist = "11111111-1111-4111-8111-111111111111";
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, 'Bastille')").run(artist);
  db.prepare("INSERT INTO Albums (id, mbid, artist_mbid, title) VALUES (1, ?, ?, 'Bad Blood')").run(album, artist);
  const seedEdition = (id: number, titles: string[]) => {
    db.prepare(`
      INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count)
      VALUES (?, ?, 1, ?, ?, 'Bad Blood', ?)
    `).run(id, `edition-${id}`, album, artist, titles.length);
    titles.forEach((title, index) => seedTrack(id, `edition-${id}`, index + 1, title));
  };
  seedEdition(1, ["Overture", "Pompeii", "Things We Lost in the Fire", "Bad Blood", "Demo"]);
  seedEdition(2, ["Pompeii", "Things We Lost in the Fire", "Bad Blood"]);

  const result = await IdentificationService.identifyUnmappedFiles(
    files(["01 Pompeii.flac", "02 Things We Lost in the Fire.flac", "03 Bad Blood.flac"], { duration: 200 }),
    album,
  );
  assert.deepEqual(result.mappedTracks, { 1: "edition-2-track-1", 2: "edition-2-track-2", 3: "edition-2-track-3" });
  assert.equal(result.averageCost, 0);
});

test("a compilation by several artists is not scored down for its artist", async () => {
  const album = "22222222-2222-4222-8222-222222222222";
  const various = "89ad4ac3-39f7-470e-963a-56509c546377";
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, 'Various Artists')").run(various);
  db.prepare("INSERT INTO Albums (id, mbid, artist_mbid, title) VALUES (1, ?, ?, 'Summer Hits')").run(album, various);
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count)
    VALUES (1, 'edition-1', 1, ?, ?, 'Summer Hits', 2)
  `).run(album, various);
  ["Living", "Pompeii"].forEach((title, index) => seedTrack(1, "edition-1", index + 1, title));

  const [match] = await IdentificationService.scoreAlbumCandidates([
    { id: 1, filename: "01 Living.flac", detected_artist: "Bakermat", detected_album: "Summer Hits" },
    { id: 2, filename: "02 Pompeii.flac", detected_artist: "Bastille", detected_album: "Summer Hits" },
  ], [{ id: album, title: "Summer Hits", artist_name: "Various Artists", num_tracks: 2 }]);
  assert.equal(match.albumScore, 1);
});
