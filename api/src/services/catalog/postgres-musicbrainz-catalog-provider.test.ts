import assert from "node:assert/strict";
import test from "node:test";

import { PostgresMusicBrainzCatalogProvider, earlierDate } from "./postgres-musicbrainz-catalog-provider.js";
import { CATALOG_DETAIL_BATCH_SIZE } from "./catalog-provider.js";

test("large MusicBrainz detail reads bound every track query and preserve every unique group", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({ connectionString: "postgresql://unused:unused@127.0.0.1:1/unused" });
  const ids = Array.from({ length: CATALOG_DETAIL_BATCH_SIZE * 2 + 3 }, (_, index) => `group-${index}`);
  const seen: string[][] = [];
  (provider as any).query = async (sql: string, values: unknown[]) => {
    assert.ok((values[0] as unknown[]).length <= CATALOG_DETAIL_BATCH_SIZE, "backend query must not expand to a whole artist");
    if (!sql.includes("WHERE rg.gid = ANY")) return [];
    const batch = values[0] as string[];
    seen.push(batch);
    return batch.map((gid) => ({ id: ids.indexOf(gid) + 1, gid, name: gid, secondary_types: [] }));
  };
  try {
    const result = await provider.getReleaseGroupDetails([...ids, ` ${ids[0]} `, ""]);
    assert.deepEqual(seen.map((batch) => batch.length), [32, 32, 3]);
    assert.deepEqual(result.map((entry) => entry.releaseGroupMbid), ids);
    assert.deepEqual(result.map((entry) => entry.detail.title), ids);
  } finally { await provider.dispose(); }
});

test("bulk MusicBrainz hydration keeps release-group and unknown-country dates", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({
    connectionString: "postgresql://unused:unused@127.0.0.1:1/unused",
  });
  const sqlCalls: string[] = [];

  (provider as any).query = async (sql: string) => {
    sqlCalls.push(sql);
    if (sql.includes("WHERE rg.gid = ANY")) {
      return [{
        id: 101,
        gid: "6bb5b3df-c963-49ef-b1e1-2c8ad370eb98",
        name: "The Spirit",
        primary_type: "Album",
        comment: "",
        artist_gid: "df60a241-3b40-4f02-a4f3-9626127dcf8e",
        secondary_types: [],
        // Deliberately earlier than the release event below: MusicBrainz's
        // release_group_meta covers every release, including releases omitted
        // from the track-bearing detail rows.
        y: 2020,
        m: 5,
        d: 15,
      }];
    }
    if (sql.includes("JOIN medium m")) {
      assert.match(sql,/track_gid_redirect redirect WHERE redirect.new_id=t.id/);
      assert.match(sql,/recording_gid_redirect redirect WHERE redirect.new_id=rec.id/);
      return [{
        rg_id: 101,
        edition_id: 201,
        release_gid: "d75f9d41-a70a-4ee1-9343-b58a628d5130",
        release_name: "The Spirit",
        status: "Official",
        barcode: null,
        release_comment: "",
        medium_pos: 1,
        format: "Digital Media",
        medium_name: "",
        track_gid: "04f5b2f0-ec1f-4b81-9dd6-61a21b451f52",
        old_track_ids: ["old-track-id"],
        old_recording_ids: ["old-recording-id"],
        track_pos: 1,
        track_number: "1",
        track_name: "The Spirit",
        track_length: 205000,
        recording_gid: "df7d32ac-46c8-4748-ad27-f6699a4a932d",
        recording_name: "The Spirit",
        recording_length: 205000,
        video: false,
        isrcs: "GBUMTEST00001",
        script_iso: "Latn",
        language_iso: "eng",
        amazon_asin: "B000123456",
      }];
    }
    if (sql.includes("release_unknown_country")) {
      return [{
        release_gid: "d75f9d41-a70a-4ee1-9343-b58a628d5130",
        y: 2021,
        m: 6,
        d: 24,
        code: null,
      }];
    }
    if (sql.includes("JOIN release_label") || sql.includes("l_release_url") || sql.includes("FROM release_group_meta")
      || sql.includes("l_genre_release_group") || sql.includes("release_group_tag")
      || sql.includes("l_release_group_url") || sql.includes("release_group_alias")) {
      if (sql.includes("JOIN release_label")) {
        return [{ release_gid: "d75f9d41-a70a-4ee1-9343-b58a628d5130", label_name: "Island", catalog_number: "I-1" }];
      }
      if (sql.includes("l_release_url")) {
        return [{
          release_gid: "d75f9d41-a70a-4ee1-9343-b58a628d5130",
          rel_type: "stream for free",
          resource: "https://tidal.com/album/123",
        }];
      }
      if (sql.includes("FROM release_group_meta")) {
        return [{ id: 101, rating: 80, rating_count: 12 }];
      }
      if (sql.includes("l_genre_release_group")) {
        return [{ rg_id: 101, genre_name: "pop" }];
      }
      if (sql.includes("release_group_tag")) {
        return [{ rg_id: 101, tag_name: "alternative" }];
      }
      if (sql.includes("l_release_group_url")) {
        return [{ rg_id: 101, rel_type: "official homepage", resource: "https://example.com/spirit" }];
      }
      if (sql.includes("release_group_alias")) {
        return [{ rg_id: 101, alias_name: "Spirit" }];
      }
    }
    throw new Error(`Unexpected SQL in fixture: ${sql}`);
  };

  try {
    const [entry] = await provider.getReleaseGroupDetails([
      "6bb5b3df-c963-49ef-b1e1-2c8ad370eb98",
    ]);

    assert.equal(entry.detail.releasedate, "2020-05-15");
    assert.equal(entry.detail.Releases[0].ReleaseDate, "2021-06-24");
    assert.deepEqual(entry.detail.Releases[0].Label, ["Island"]);
    assert.deepEqual(entry.detail.Releases[0].CatalogNumbers, ["I-1"]);
    assert.equal(entry.detail.Releases[0].Asin, "B000123456");
    assert.equal(entry.detail.Releases[0].Script, "Latn");
    assert.equal(entry.detail.Releases[0].Language, "eng");
    assert.deepEqual(entry.detail.Releases[0].ExternalUrls, ["https://tidal.com/album/123"]);
    assert.deepEqual(entry.detail.Releases[0].Tracks[0].Isrcs, ["GBUMTEST00001"]);
    assert.deepEqual(entry.detail.Releases[0].Tracks[0].OldIds,["old-track-id"]);
    assert.deepEqual(entry.detail.Releases[0].Tracks[0].OldRecordingIds,["old-recording-id"]);
    assert.deepEqual(entry.detail.genres, ["pop", "alternative"]);
    assert.deepEqual(entry.detail.aliases, ["Spirit"]);
    assert.deepEqual(entry.detail.links, [{ type: "official homepage", target: "https://example.com/spirit" }]);
    assert.deepEqual(entry.detail.rating, { Count: 12, Value: 8 });
    assert.ok(sqlCalls.some((sql) => sql.includes("release_group_meta")));
    assert.ok(sqlCalls.some((sql) => sql.includes("release_unknown_country")));
    assert.ok(sqlCalls.some((sql) => sql.includes("release_label")));
  } finally {
    await provider.dispose();
  }
});

test("local MusicBrainz video recordings include the recording comment", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({
    connectionString: "postgresql://unused:unused@127.0.0.1:1/unused",
  });

  (provider as any).query = async (sql: string) => {
    if (sql.includes("FROM artist WHERE gid")) {
      return [{ id: 9 }];
    }
    if (sql.includes("string_agg") && sql.includes("rec.video = true")) {
      assert.match(sql, /rec\.comment/, "video browse must select recording.comment");
      return [{
        id: 1,
        gid: "video-gid",
        name: "Overjoyed",
        length: 195000,
        comment: "Watch Listen Tell session",
        artist_credit: 4,
        isrcs: null,
      }];
    }
    if (sql.includes("ce3de655")) return [];
    if (sql.includes("free streaming")) return [];
    if (sql.includes("artist_credit = ANY")) {
      return [{
        artist_credit: 4,
        artist_gid: "artist-gid",
        name: "Bastille",
        join_phrase: null,
      }];
    }
    throw new Error(`Unexpected SQL in fixture: ${sql}`);
  };

  try {
    const recordings = await provider.getArtistVideoRecordings(
      "7808accb-6395-4b25-858c-678bbb73896b",
    );
    assert.equal(recordings.length, 1);
    assert.equal(recordings[0].title, "Overjoyed");
    assert.equal(recordings[0].disambiguation, "Watch Listen Tell session");
  } finally {
    await provider.dispose();
  }
});

test("earlierDate compares partial ISO dates with precision preference", () => {
  assert.equal(earlierDate(null, null), null);
  assert.equal(earlierDate("2016-04-29", null), "2016-04-29");
  assert.equal(earlierDate(null, "2016-04-29"), "2016-04-29");

  // Higher precision is preserved when year matches
  assert.equal(earlierDate("2016", "2016-04-29"), "2016-04-29");
  assert.equal(earlierDate("2016-04-29", "2016"), "2016-04-29");
  assert.equal(earlierDate("2016-04", "2016-04-29"), "2016-04-29");
  assert.equal(earlierDate("2016-04-29", "2016-04"), "2016-04-29");

  // Strictly earlier year wins
  assert.equal(earlierDate("2015", "2016-04-29"), "2015");
  assert.equal(earlierDate("2016-04-29", "2015"), "2015");
  assert.equal(earlierDate("2015-12-31", "2016-01-01"), "2015-12-31");

  // Strictly earlier month/day wins
  assert.equal(earlierDate("2016-03-01", "2016-04-29"), "2016-03-01");
  assert.equal(earlierDate("2016-04-29", "2016-03-01"), "2016-03-01");
  assert.equal(earlierDate("2016-04-15", "2016-04-29"), "2016-04-15");
  assert.equal(earlierDate("2016-04-29", "2016-04-15"), "2016-04-15");
});

test("track artist credits come from the track's own artist credit, in bounded batches, keyed by the requested MBID", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({ connectionString: "postgresql://unused:unused@127.0.0.1:1/unused" });
  const tracks = Array.from({ length: 501 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
  const batches: number[] = [];
  (provider as any).query = async (sql: string, values: unknown[]) => {
    assert.match(sql, /acn\.artist_credit = requested\.artist_credit/);
    assert.match(sql, /track_gid_redirect/);
    const batch = values[0] as string[];
    batches.push(batch.length);
    if (!batch.includes(tracks[0])) return [];
    return [
      { requested_gid: tracks[0].toUpperCase(), position: 0, artist_gid: "a3ee920f-4e7f-4993-8aca-4b8538cfaa4a", artist_name: "Afrojack", artist_sort_name: "Afrojack", credited_name: "AFROJACK", join_phrase: " feat. " },
      { requested_gid: tracks[0], position: 1, artist_gid: "481cbdd9-02ac-46fd-825f-afed658bc505", artist_name: "Eva Simons", artist_sort_name: "Simons, Eva", credited_name: "Eva Simons", join_phrase: "" },
    ];
  };
  try {
    const result = await provider.getTrackArtistCredits([...tracks, "not-a-uuid", tracks[0]]);
    assert.deepEqual(batches, [500, 1]);
    assert.deepEqual(result.get(tracks[0]), [
      { artistId: "a3ee920f-4e7f-4993-8aca-4b8538cfaa4a", artistName: "Afrojack", artistSortName: "Afrojack", creditedName: "AFROJACK", joinPhrase: " feat. " },
      { artistId: "481cbdd9-02ac-46fd-825f-afed658bc505", artistName: "Eva Simons", artistSortName: "Simons, Eva", creditedName: "Eva Simons", joinPhrase: "" },
    ]);
    assert.equal(result.size, 1);
  } finally { await provider.dispose(); }
});

test("an album carries its own credit and those of its editions, tracks and recordings", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({ connectionString: "postgresql://unused:unused@127.0.0.1:1/unused" });
  const names: Record<number, Array<[string, string, string]>> = {
    1: [["vic", "Vic Mensa", ""]],
    2: [["vic", "Vic Mensa", " feat. "], ["ye", "Kanye West", ""]],
  };
  (provider as any).query = async (sql: string, values: unknown[]) => {
    if (sql.includes("WHERE rg.gid = ANY")) return [{ id: 7, gid: "rg", name: "U Mad", secondary_types: [], artist_credit: 1 }];
    if (sql.includes("JOIN track t ON")) return [{
      rg_id: 7, edition_id: 1, release_gid: "release", release_name: "U Mad", medium_pos: 1, track_gid: "track", track_pos: 1,
      track_name: "U Mad", recording_gid: "recording", recording_name: "U Mad", video: false, isrcs: null, old_track_ids: [], old_recording_ids: [],
      release_credit: 1, track_credit: 2, recording_credit: 2,
    }];
    if (sql.includes("acn.artist_credit = ANY")) return (values[0] as number[]).flatMap((id) => names[id].map(([gid, name, join]) => (
      { artist_credit: id, artist_gid: gid, artist_name: gid === "ye" ? "Ye" : name, artist_sort_name: null, name, join_phrase: join }
    )));
    return [];
  };
  const printed = (credits?: Array<{ artistName: string; creditedName: string; joinPhrase: string }>) => (
    credits?.map((credit) => `${credit.creditedName}[${credit.artistName}]${credit.joinPhrase}`).join("")
  );
  try {
    const [{ detail }] = await provider.getReleaseGroupDetails(["rg"]);
    const [release] = detail.Releases;
    assert.equal(detail.artistid, "vic");
    assert.equal(printed(detail.ArtistCredits), "Vic Mensa[Vic Mensa]");
    assert.equal(printed(release.ArtistCredits), "Vic Mensa[Vic Mensa]");
    assert.equal(printed(release.Tracks[0].ArtistCredits), "Vic Mensa[Vic Mensa] feat. Kanye West[Ye]");
    assert.equal(printed(release.Tracks[0].RecordingArtistCredits), "Vic Mensa[Vic Mensa] feat. Kanye West[Ye]");
  } finally { await provider.dispose(); }
});

test("folksonomy genres keep only tags MusicBrainz recognises as genres", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({ connectionString: "postgresql://unused:unused@127.0.0.1:1/unused" });
  let tagSql = "";
  (provider as any).query = async (sql: string) => {
    if (sql.includes("JOIN release_group_tag")) tagSql = sql;
    if (sql.includes("WHERE rg.gid = ANY")) return [{ id: 1, gid: "rg", name: "rg", secondary_types: [] }];
    return [];
  };
  try {
    await provider.getReleaseGroupDetails(["rg"]);
    assert.match(tagSql, /FROM genre g WHERE lower\(g\.name\) = lower\(t\.name\)/);
    assert.match(tagSql, /FROM genre_alias ga/);
  } finally { await provider.dispose(); }
});

test("artist locale aliases: unended aliases with a locale, grouped per requested artist", async () => {
  const provider = new PostgresMusicBrainzCatalogProvider({ connectionString: "postgresql://unused:unused@127.0.0.1:1/unused" });
  let aliasSql = "";
  const tchaikovsky = "9ddd7abc-9e1b-471d-8031-583bc6bc8be9";
  const other = "a3ee920f-4e7f-4993-8aca-4b8538cfaa4a";
  (provider as any).query = async (sql: string) => {
    aliasSql = sql;
    return [
      { artist_gid: tchaikovsky.toUpperCase(), name: "Pyotr Ilyich Tchaikovsky", sort_name: "Tchaikovsky, Pyotr Ilyich", locale: "en", primary_for_locale: true, type_name: "Artist name" },
      { artist_gid: tchaikovsky, name: " ", sort_name: null, locale: "de", primary_for_locale: false, type_name: null },
    ];
  };
  try {
    const result = await provider.getArtistLocaleAliases([tchaikovsky, other, "nope"]);
    assert.match(aliasSql, /NOT aa\.ended/);
    assert.match(aliasSql, /aa\.locale IS NOT NULL/);
    assert.deepEqual(result.get(tchaikovsky), [
      { name: "Pyotr Ilyich Tchaikovsky", sortName: "Tchaikovsky, Pyotr Ilyich", locale: "en", primaryForLocale: true, type: "Artist name" },
    ]);
    assert.deepEqual(result.get(other), []);
    assert.equal(result.size, 2);
  } finally { await provider.dispose(); }
});
