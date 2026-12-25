import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createBaselineSchemaV41 } from "../../database.js";
import { imitatesEdition, isDerivativeProviderRelease, listDerivativeSourceFiles } from "./derivative-release.js";

test("derivative markers are karaoke, tribute, and originally-performed-by", () => {
  assert.equal(isDerivativeProviderRelease({
    title: "Song (Originally Performed by Bastille) [Karaoke Version]",
  }), true);
  assert.equal(isDerivativeProviderRelease({ title: "Tribute to Bastille" }), true);
  assert.equal(isDerivativeProviderRelease({ version: "In the style of Bastille" }), true);
  assert.equal(isDerivativeProviderRelease({
    title: "Pompeii",
    artistCredit: "Originally Performed by Bastille",
  }), true);
  assert.equal(isDerivativeProviderRelease({ title: "Pompeii", label: "Karaoke Legends" }), true);
  assert.equal(isDerivativeProviderRelease({ version: "Cover Version" }), true);
  assert.equal(isDerivativeProviderRelease({ title: "Give Me the Future", artistCredit: "Bastille" }), false);
  assert.equal(isDerivativeProviderRelease({ title: "Cover Me" }), false);
  assert.equal(isDerivativeProviderRelease({ title: "Tribute" }), false);
});

test("a version by somebody else is recognised from how the services name it", () => {
  for (const [title, canonical, artist, artistCredit] of [
    ["Give Me Everything - Single (Pitbull, Ne-Yo, Afrojack & Nayer Tribute)", "Give Me Everything", "Pitbull", "Party Hit Kings"],
    ["Blame: Tribute to Calvin Harris, Vic Mensa", "Blame", "Calvin Harris", "Roc Mixing"],
    ["It's on Again (Tribute to Alicia Keys)", "The Amazing Spider-Man 2", "Hans Zimmer", "Krazed Platinum"],
    ["Birthday Song (Instrumental Tribute)", "Birthday Song", "2 Chainz", "2 Chainz Tribute Team"],
    ["Trust Nobody (Originally by Cashmere Cat, Selena Gomez and Tory Lanez)", "Trust Nobody", "Cashmere Cat", ""],
    ["Fearless (Karaoke Version)", "Fearless platinum edition", "Taylor Swift", "Taylor Swift"],
  ]) {
    assert.equal(isDerivativeProviderRelease({ title, artistCredit }, { title: canonical, artist, trackTitles: ["Song"] }), true, title);
  }
});

test("an artist's own cover, tribute or karaoke release is a release like any other", () => {
  for (const [title, canonical, artist, artistCredit, track] of [
    ["Taylor Swift Karaoke: 1989 (Deluxe)", "Taylor Swift Karaoke: 1989 D.L.X.", "Taylor Swift", "Taylor Swift", "Style"],
    ["So, You Think You Can Sing? (Official PMJ Karaoke Tracks)", "So You Think You Can Sing", "Postmodern Jukebox", "", "Creep (karaoke version)"],
    ["Unforgettable: A Tribute To Dinah Washington", "Take a Look: Complete on Columbia", "Aretha Franklin", "Aretha Franklin", "Soulville"],
    ["Forever Yours (Avicii Tribute)", "Forever Yours (Avicii Tribute)", "Kygo", "Kygo", "Forever Yours"],
    ["Do What U Want (Originally Performed By Lady GaGa)", "Do What U Want", "Postmodern Jukebox", "Scott Bradlee's Postmodern Jukebox", "Do What U Want"],
    ["Peppa Sauce (Tribute to Jimi Hendrix, Pepperland, Sept. 18, 1970) [Live]", "Peppa Sauce", "Steve Miller Band", "", "Peppa Sauce"],
  ]) {
    assert.equal(isDerivativeProviderRelease({ title, artistCredit }, { title: canonical, artist, trackTitles: [track] }), false, title);
  }
});

test("lists on-disk files from a karaoke source and does not delete them", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-derivative-files-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    createBaselineSchemaV41(db);
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist', 'Bastille');
      INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid)
      VALUES (1, 'rg', 1, 'Pompeii', 'artist');
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
      VALUES (1, 'rel', 1, 'Pompeii', 'rg', 'artist');
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title) VALUES
        (1, 'tidal', 'release', 'karaoke-album', 'Pompeii (Originally Performed by Bastille) [Karaoke Version]'),
        (2, 'tidal', 'track', 'karaoke-track', 'Pompeii');
      INSERT INTO ProviderEditionMatches (
        provider_edition_item_id, edition_id, relation, match_state,
        decision_source, confidence, method, matcher_version
      ) VALUES (1, 1, 'exact', 'accepted', 'automatic', 1, 'prior', 5);
      INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
      VALUES (1, 2, 1, 1);
      INSERT INTO TrackFiles (
        album_edition_id, provider_item_id, file_path, relative_path,
        library_root, filename, extension, file_type
      ) VALUES (
        1, 2, '/music/Pompeii.flac', 'Pompeii.flac', '/music', 'Pompeii.flac', '.flac', 'track'
      );
    `);
    const before = (db.prepare("SELECT COUNT(*) AS n FROM TrackFiles").get() as { n: number }).n;
    const files = listDerivativeSourceFiles(db);
    assert.equal(files.length, 1);
    assert.equal(files[0]?.filePath, "/music/Pompeii.flac");
    assert.equal(files[0]?.provider, "tidal");
    assert.equal(files[0]?.providerId, "karaoke-album");
    assert.equal(files[0]?.marker, "karaoke");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM TrackFiles").get() as { n: number }).n, before);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a release that none of the album's artists made is not the album, unless it has its barcode", () => {
  const db = new Database(":memory:");
  createBaselineSchemaV41(db);
  db.exec(`
    INSERT INTO ArtistMetadata (id, mbid, name, sort_name, aliases) VALUES
      (1, 'zayn', 'ZAYN', 'ZAYN', '[{"name":"Zayn Malik"}]'), (2, 'sia', 'Sia', 'Sia', '[]'),
      (3, 'prokofiev', 'Сергей Прокофьев', 'Prokofiev, Sergei', '[]'), (4, 'shaham', 'Gil Shaham', 'Shaham, Gil', '[]');
    INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES
      (1, 'dusk', 1, 'Dusk Till Dawn', 'zayn'), (2, 'concertos', 3, 'Violin Concertos', 'prokofiev');
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid, barcode) VALUES
      (1, 'dusk-1', 1, 'Dusk Till Dawn', 'dusk', 'zayn', '0886446712345'), (2, 'concertos-1', 2, 'Violin Concertos', 'concertos', 'prokofiev', NULL);
    INSERT INTO Recordings (id, mbid, title, artist_metadata_id) VALUES (1, 'r1', 'Dusk Till Dawn', 1), (2, 'r2', 'Concerto', 3);
    INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name) VALUES
      (1, 1, 0, 'ZAYN'), (1, 2, 1, 'Sia'), (2, 3, 0, 'Prokofiev'), (2, 4, 1, 'Gil Shaham');
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES
      ('t1', 1, 'dusk-1', 1, 'r1', 'Dusk Till Dawn', 1, 1), ('t2', 2, 'concertos-1', 2, 'r2', 'Concerto', 1, 1);
  `);
  const releaseBy = (provider: string, names: string[], upc: string | null = null) => {
    const release = Number(db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, upc) VALUES (?, 'release', ?, 'Release', ?)")
      .run(provider, names.join() + upc, upc).lastInsertRowid);
    names.forEach((name, ordinal) => {
      const artist = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES (?, 'artist', ?, ?)")
        .run(provider, `${release}-${name}`, name).lastInsertRowid;
      db.prepare("INSERT INTO ProviderItemCredits (item_id, artist_item_id, ordinal, credited_name) VALUES (?, ?, ?, ?)").run(release, artist, ordinal, name);
    });
    return release;
  };
  const refused = (names: string[], edition: number, upc: string | null = null, provider = "deezer") =>
    imitatesEdition(db, releaseBy(provider, names, upc), edition);

  assert.equal(refused(["Jag1", "Martine Trépanier"], 1), true);
  assert.equal(refused(["Vadim Gluzman"], 2), true, "another violinist plays the same concertos");

  assert.equal(refused(["Zayn"], 1), false);
  assert.equal(refused(["Zayn Malik"], 1), false, "an alias");
  assert.equal(refused(["SIA"], 1), false, "a guest of the album");
  assert.equal(refused(["Gil Shaham & Orpheus Chamber Orchestra"], 2), false);
  assert.equal(refused([], 1), false, "the service names nobody");

  db.exec(`
    INSERT INTO ArtistMetadata (id, mbid, name, aliases) VALUES (5, 'mozart', 'Wolfgang Amadeus Mozart', '[{"name":"Mozart"}]'), (6, 'galway', 'James Galway', '[]');
    INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (3, 'flute', 5, 'Flute Concertos', 'mozart');
    INSERT INTO ReleaseGroupArtistCredits (release_group_id, artist_id, ordinal, credited_name) VALUES (3, 5, 0, 'Mozart'), (3, 6, 1, 'James Galway');
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid) VALUES (4, 'flute-1', 3, 'Flute Concertos', 'flute', 'mozart');
    INSERT INTO Recordings (id, mbid, title, artist_metadata_id) VALUES (3, 'r3', 'Flute Concerto no. 1', 6);
    INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name) VALUES (3, 6, 0, 'James Galway');
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES ('t3', 4, 'flute-1', 3, 'r3', 'Flute Concerto no. 1', 1, 1);
  `);
  assert.equal(refused(["Mozart", "Patrick Gallois"], 4), true, "the composer next to another performer");
  assert.equal(refused(["Mozart", "James Galway", "Academy of St Martin in the Fields"], 4), false);
  assert.equal(refused(["Wolfgang Amadeus Mozart"], 4), false, "the composer alone says nothing about who plays");
  assert.equal(refused(["Prokofiev", "Vadim Gluzman"], 2), false, "MusicBrainz credits these recordings to the composer too");
  assert.equal(refused(["Various Artists"], 1), false);
  assert.equal(refused(["Jag1"], 1, "886446712345"), false, "the barcode of the album");
  assert.equal(refused(["user-8812"], 1, null, "soundcloud"), false, "the account that uploaded it");

  db.exec(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid) VALUES (3, 'concertos-2', 2, 'Violin Concertos', 'concertos', 'prokofiev');
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position, length_ms)
      SELECT 'c' || value, 3, 'concertos-2', 2, 'r2', 'Concerto', 1, value, 200000 FROM json_each('[1,2,3,4]');
  `);
  const withLengths = (names: string[], lengths: number[]) => {
    const release = releaseBy("tidal", names, String(lengths));
    lengths.forEach((length, index) => {
      const track = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms) VALUES ('tidal', 'track', ?, 'Concerto', ?)")
        .run(`${release}-${index}`, length).lastInsertRowid;
      db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, ?)").run(release, track, index + 1);
    });
    return imitatesEdition(db, release, 3);
  };
  assert.equal(withLengths(["The Cast"], [201_000, 200_000, 199_000, 202_000]), false, "the same recording under the name of its performers");
  assert.equal(withLengths(["The Cast"], [201_000, 200_000, 199_000, 205_000]), true, "another performance");
  assert.equal(withLengths(["The Cast"], [201_000, 200_000, 199_000]), true, "too few tracks to tell");
  db.close();
});
