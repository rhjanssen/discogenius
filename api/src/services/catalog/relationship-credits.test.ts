import assert from "node:assert/strict";
import test, { after } from "node:test";

import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { fetchRelationshipBundle } from "./musicbrainz-relationship-query.js";
import {
  creditsFromRelationRows,
  picardCreditTags,
  type RelationshipCredit,
} from "./relationship-credit-model.js";

const { tempDir } = prepareActiveSchemaEnv("relationship-credits");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));
const { applyRelationshipRefreshAsync, loadCreditSnapshot } = await import("../metadata/relationship-credit-store.js");

const RECORDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const RELEASE = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const WORK = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const COMPOSER = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";

test("relationship rows become Picard credits and skip mastering and instrumental lyricists", () => {
  const credits = creditsFromRelationRows("recording", [
    {
      entity_mbid: RECORDING, relation_id: 1, link_order: 1, link_type: "instrument",
      artist_mbid: "a", credited_name: "Gus Guitar", sort_name: "Guitar, Gus",
      attribute_name: "guitar", attribute_credit: null,
    },
    {
      entity_mbid: RECORDING, relation_id: 1, link_order: 1, link_type: "instrument",
      artist_mbid: "a", credited_name: "Gus Guitar", sort_name: "Guitar, Gus",
      attribute_name: "guest", attribute_credit: null,
    },
    {
      entity_mbid: RECORDING, relation_id: 2, link_order: 2, link_type: "mastering",
      artist_mbid: "m", credited_name: "Master", sort_name: "Master",
      attribute_name: null, attribute_credit: null,
    },
    {
      entity_mbid: RECORDING, relation_id: 3, link_order: 3, link_type: "mix-DJ",
      artist_mbid: "d", credited_name: "DJ Dee", sort_name: null,
      attribute_name: "medium 2", attribute_credit: null,
    },
  ]);
  assert.equal(credits.find((credit) => credit.role === "performer")?.attribute, "guest guitar");
  assert.equal(credits.some((credit) => credit.role === "mastering"), true);
  const tags = picardCreditTags({
    credits: [
      ...credits,
      {
        scope: "work", entityMbid: WORK, role: "lyricist", attribute: "",
        artistMbid: "l", creditedName: "Hidden Lyricist", sortName: null, order: 1, mediumPosition: null,
      },
      {
        scope: "recording", entityMbid: RECORDING, role: "composer", attribute: "",
        artistMbid: COMPOSER, creditedName: "Johann Sebastian Bach", sortName: "Bach, Johann Sebastian",
        order: 1, mediumPosition: null,
      },
    ],
    works: [{ recordingMbid: RECORDING, workMbid: WORK, title: "Prelude", order: 1, instrumental: true }],
    mediumPosition: 1,
  });
  assert.equal(tags.some((tag) => tag.value === "Hidden Lyricist"), false);
  assert.equal(tags.some((tag) => tag.tag === "mastering"), false);
  assert.equal(tags.some((tag) => tag.tag === "djmixer"), false);
  assert.deepEqual(
    tags.filter((tag) => tag.tag === "composer" || tag.tag === "composersort" || tag.tag === "work").map((tag) => tag.value),
    ["Johann Sebastian Bach", "Bach, Johann Sebastian", "Prelude"],
  );
  const onSecondDisc = picardCreditTags({
    credits,
    works: [],
    mediumPosition: 2,
  });
  assert.deepEqual(onSecondDisc.filter((tag) => tag.tag === "djmixer").map((tag) => tag.value), ["DJ Dee"]);
});

test("a missing relationship payload keeps credits and an empty mirror payload clears them", async () => {
  db.prepare("INSERT INTO Recordings (mbid, title) VALUES (?, 'Prelude')").run(RECORDING);
  db.exec("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'bach', 'Bach')");
  db.exec("INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title) VALUES (1, 'preludes', 1, 'bach', 'Preludes')");
  db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (?, 1, 'preludes', 'bach', 'Preludes')
  `).run(RELEASE);
  const recCredit: RelationshipCredit = {
    scope: "recording", entityMbid: RECORDING, role: "composer", attribute: "",
    artistMbid: COMPOSER, creditedName: "Bach", sortName: "Bach, J.S.", order: 1, mediumPosition: null,
  };
  const releaseCredit: RelationshipCredit = {
    scope: "release", entityMbid: RELEASE, role: "producer", attribute: "",
    artistMbid: COMPOSER, creditedName: "Producer Bach", sortName: null, order: 1, mediumPosition: null,
  };
  const workCredit: RelationshipCredit = {
    scope: "work", entityMbid: WORK, role: "lyricist", attribute: "",
    artistMbid: COMPOSER, creditedName: "Lyricist Bach", sortName: null, order: 1, mediumPosition: null,
  };
  const bundle = {
    queriedRecordingMbids: [RECORDING],
    queriedReleaseMbids: [RELEASE],
    credits: [recCredit, releaseCredit, workCredit],
    works: [{ recordingMbid: RECORDING, workMbid: WORK, title: "Prelude", order: 1, instrumental: false }],
  };
  await applyRelationshipRefreshAsync(bundle);
  const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const before = changes();
  await applyRelationshipRefreshAsync(bundle);
  assert.equal(changes(), before, "a refresh that brings nothing new writes nothing");
  await applyRelationshipRefreshAsync({ ...bundle, credits: [recCredit, releaseCredit, { ...workCredit, creditedName: "J.S. Bach" }] });
  assert.deepEqual(
    loadCreditSnapshot(db, [RECORDING], [RELEASE])?.credits.map((credit) => credit.creditedName).sort(),
    ["Bach", "J.S. Bach", "Producer Bach"],
  );
  await applyRelationshipRefreshAsync(null);
  const kept = loadCreditSnapshot(db, [RECORDING], [RELEASE]);
  assert.equal(kept?.known.has(RECORDING), true);
  assert.equal(kept?.credits.length, 3);
  assert.equal(kept?.works.length, 1);
  assert.equal(kept?.credits.some((c) => c.scope === "recording"), true);
  assert.equal(kept?.credits.some((c) => c.scope === "release"), true);
  assert.equal(kept?.credits.some((c) => c.scope === "work"), true);
  await applyRelationshipRefreshAsync({
    queriedRecordingMbids: [RECORDING],
    queriedReleaseMbids: [RELEASE],
    credits: [],
    works: [],
  });
  const cleared = loadCreditSnapshot(db, [RECORDING], [RELEASE]);
  assert.equal(cleared?.known.has(RECORDING), true);
  assert.equal(cleared?.credits.length, 0);
  assert.equal(cleared?.works.length, 0);
});

test("replacing relationship credits for 500 recordings stays bounded", async () => {
  const insert = db.prepare("INSERT INTO Recordings (mbid, title) VALUES (?, 'Prelude')");
  const mbids: string[] = [];
  const credits: RelationshipCredit[] = [];
  for (let index = 0; index < 500; index += 1) {
    const mbid = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    mbids.push(mbid);
    insert.run(mbid);
    credits.push({
      scope: "recording", entityMbid: mbid, role: "composer", attribute: "",
      artistMbid: COMPOSER, creditedName: "Bach", sortName: "Bach, Johann Sebastian",
      order: 1, mediumPosition: null,
    });
    credits.push({
      scope: "recording", entityMbid: mbid, role: "performer", attribute: "guitar",
      artistMbid: COMPOSER, creditedName: "Bach", sortName: null, order: 2, mediumPosition: null,
    });
  }
  const started = Date.now();
  await applyRelationshipRefreshAsync({
    queriedRecordingMbids: mbids,
    queriedReleaseMbids: [],
    credits,
    works: [],
  });
  const elapsedMs = Date.now() - started;
  console.log(`relationship credit replace for 500 recordings: ${elapsedMs}ms`);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM CatalogRelationshipCredits WHERE scope = 'recording'").get() as { n: number }).n, 1000);
  assert.ok(elapsedMs < 3000, `credit replace took ${elapsedMs}ms`);
});

test("mirror relationship SQL uses uuid arrays", async () => {
  const calls: string[] = [];
  const bundle = await fetchRelationshipBundle(async (sql, values) => {
    calls.push(sql);
    assert.equal(Array.isArray(values[0]), true);
    assert.equal(sql.includes("ANY($1::uuid[])"), true);
    assert.equal(sql.includes("json_each"), false);
    return [];
  }, [RECORDING], [RELEASE]);
  assert.deepEqual(bundle.queriedRecordingMbids, [RECORDING]);
  assert.deepEqual(bundle.queriedReleaseMbids, [RELEASE]);
  assert.equal(bundle.credits.length, 0);
  assert.ok(calls.some((sql) => sql.includes("l_artist_recording")));
  assert.ok(calls.some((sql) => sql.includes("l_artist_release")));
  assert.ok(calls.some((sql) => sql.includes("l_recording_work")));
});

test("everyone who wrote a song is kept, though MusicBrainz gives them one shared link row", async () => {
  const relations = ["Dave McCabe", "Abi Harding", "Sean Payne"].map((name, index) => ({ id: 100 + index, link: 7, name }));
  const bundle = await fetchRelationshipBundle(async <T>(sql: string) => {
    if (sql.includes("l_recording_work")) {
      return [{ recording_mbid: RECORDING, work_mbid: WORK, work_title: "Valerie", link_order: 0, instrumental: false }] as T[];
    }
    if (!sql.includes("l_artist_work")) return [];
    const column = /rel\.(id|link) AS relation_id/.exec(sql)![1] as "id" | "link";
    return relations.map((relation) => ({
      entity_mbid: WORK, relation_id: relation[column], link_order: 0, link_type: "writer",
      artist_mbid: `artist-${relation.id}`, credited_name: relation.name, sort_name: null,
      attribute_name: null, attribute_credit: null,
    })) as T[];
  }, [RECORDING], []);
  const tags = picardCreditTags({ credits: bundle.credits, works: bundle.works, mediumPosition: 1 });
  assert.deepEqual(tags.filter((tag) => tag.tag === "writer").map((tag) => tag.value).sort(), ["Abi Harding", "Dave McCabe", "Sean Payne"]);
});
