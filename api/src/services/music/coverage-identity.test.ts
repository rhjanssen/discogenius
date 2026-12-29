import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyRecordingVersion,
  recordingsCompatible,
  resolveCoverageUnits,
  titleWithVersion,
  type CoverageOptions,
  type CoverageRecording,
} from "./coverage-identity.js";

function rec(
  recordingId: number,
  title: string,
  lengthMs: number | null,
  extra: Partial<CoverageRecording> = {},
): CoverageRecording {
  return { recordingId, title, lengthMs, ...extra };
}

function merged(recordings: CoverageRecording[]) {
  const { unitByRecording } = resolveCoverageUnits(recordings);
  return (a: number, b: number) => unitByRecording.get(a) === unitByRecording.get(b);
}

const says = (disambiguation: string): Partial<CoverageRecording> => ({ disambiguation });

/* ── Generic identity rules (synthetic, table-driven) ───────────────── */

test("one Recording is one coverage unit by default", () => {
  const { unitByRecording } = resolveCoverageUnits([
    rec(1, "A", 200000),
    rec(2, "B", 200000),
    rec(3, "C", 200000),
  ]);
  assert.equal(new Set(unitByRecording.values()).size, 3);
});

test("compatibility vetoes are title, version and duration", () => {
  const cases: Array<{
    name: string;
    left: CoverageRecording;
    right: CoverageRecording;
    compatible: boolean;
    reason?: string;
  }> = [
    {
      name: "different works never merge",
      left: rec(1, "Pompeii", 214148),
      right: rec(2, "Oblivion", 196000),
      compatible: false,
      reason: "title_mismatch",
    },
    {
      name: "a remix is a different performance",
      left: rec(1, "Overjoyed", 206253),
      right: rec(2, "Overjoyed (Distance remix)", 305000),
      compatible: false,
      reason: "version_mismatch",
    },
    {
      name: "a live version is a different performance",
      left: rec(1, "Bad Blood", 212613),
      right: rec(2, "Bad Blood (live piano version)", 206000),
      compatible: false,
      reason: "version_mismatch",
    },
    {
      name: "an acoustic version is a different performance",
      left: rec(1, "Flaws", 200000),
      right: rec(2, "Flaws (acoustic)", 201000),
      compatible: false,
      reason: "version_mismatch",
    },
    {
      name: "a demo is a different performance",
      left: rec(1, "Poet", 165000),
      right: rec(2, "Poet (Dan's Bedroom Demo)", 195746),
      compatible: false,
      reason: "version_mismatch",
    },
    {
      name: "an en-dash suffix marker is read like a bracketed one",
      left: rec(1, "Oblivion", 196000),
      right: rec(2, "Oblivion – Capitol Studios 2013 Live", 192296),
      compatible: false,
      reason: "version_mismatch",
    },
    {
      name: "the same work at incompatible lengths is a different performance",
      left: rec(1, "Money for Nothing", 423000),
      right: rec(2, "Money for Nothing", 506400),
      compatible: false,
      reason: "duration_mismatch",
    },
    {
      name: "a remaster is the same performance",
      left: rec(1, "Pompeii", 214148),
      right: rec(2, "Pompeii (2023 Remaster)", 214000),
      compatible: true,
    },
    {
      name: "clean and explicit twins are the same performance",
      left: rec(1, "Bad Blood", 212613, { disambiguation: "explicit" }),
      right: rec(2, "Bad Blood", 212613, { disambiguation: "clean" }),
      compatible: true,
    },
    {
      name: "a clean edit only has words taken out",
      left: rec(1, "Back It Up", 160000, { disambiguation: "explicit" }),
      right: rec(2, "Back It Up", 160000, { disambiguation: "clean edit" }),
      compatible: true,
    },
    {
      name: "an edited version that is just as long is the clean one",
      left: rec(1, "Bitch, Don’t Kill My Vibe", 311000, { disambiguation: "explicit" }),
      right: rec(2, "Bitch, Don’t Kill My Vibe (edited version)", 310000, { disambiguation: "clean" }),
      compatible: true,
    },
    {
      name: "a clean radio edit is still a radio edit",
      left: rec(1, "Back It Up", 160000, { disambiguation: "explicit" }),
      right: rec(2, "Back It Up (clean radio edit)", 160000),
      compatible: false,
      reason: "version_mismatch",
    },
    {
      name: "an unknown duration is not a conflict",
      left: rec(1, "Pompeii", null),
      right: rec(2, "Pompeii", 214148),
      compatible: true,
    },
    {
      name: "masked profanity is the same title, not a different song",
      left: rec(1, "Fuck Me Pumps", 200000),
      right: rec(2, "F*** Me Pumps", 200400),
      compatible: true,
    },
    {
      name: "a dash-masked spelling matches too",
      left: rec(1, "Fuck Me Pumps", 200000),
      right: rec(2, "F--- Me Pumps", 200400),
      compatible: true,
    },
    {
      name: "masking does not make unrelated words equal",
      left: rec(1, "Bass", 200000),
      right: rec(2, "B--b", 200400),
      compatible: false,
      reason: "title_mismatch",
    },
    {
      name: "a title that merely contains a qualifier word keeps its meaning",
      left: rec(1, "Live and Let Die", 200000),
      right: rec(2, "Live and Let Die", 200500),
      compatible: true,
    },
  ];

  for (const testCase of cases) {
    const verdict = recordingsCompatible(testCase.left, testCase.right);
    assert.equal(
      verdict.compatible,
      testCase.compatible,
      `${testCase.name}: expected compatible=${testCase.compatible}`,
    );
    if (!verdict.compatible && testCase.reason) {
      assert.equal(verdict.reason, testCase.reason, testCase.name);
    }
  }
});

test("version classification separates the work from its markers", () => {
  assert.deepEqual(
    classifyRecordingVersion("Bad Blood (live piano version)"),
    { baseTitle: "bad blood", qualifiers: new Set(["live", "piano version"]) },
  );
  assert.deepEqual(
    classifyRecordingVersion("Pompeii", "explicit"),
    { baseTitle: "pompeii", qualifiers: new Set(["explicit"]) },
  );
});

test("masked and unmasked spellings resolve to one coverage unit", () => {
  // Catalogues censor inconsistently; three spellings of one song must not
  // become three wanted units the library then tries to acquire separately.
  const { unitByRecording } = resolveCoverageUnits([
    rec(1, "Fuck Me Pumps", 200000),
    rec(2, "F*** Me Pumps", 200400),
    rec(3, "F--- Me Pumps", 200200),
  ]);
  assert.equal(new Set(unitByRecording.values()).size, 1);
});

test("strongly evidenced duplicate Recordings do collapse", () => {
  const isMerged = merged([
    rec(1, "Pompeii", 214148, { isrcs: ["GBAAA1200795"] }),
    rec(2, "Pompeii", 214000, { isrcs: ["gbaaa-1200795"] }),
  ]);
  assert.equal(isMerged(1, 2), true, "same ISRC, same work, same length");
});

test("an exact catalogue alias merges without needing similarity", () => {
  const isMerged = merged([
    rec(1, "Pompeii", 214148, { aliasRecordingIds: [2] }),
    rec(2, "Pompeii (2013 mono edit)", 999000),
  ]);
  assert.equal(isMerged(1, 2), true, "MusicBrainz merges are identity, not a guess");
});

test("ISRC alone cannot merge across a version conflict", () => {
  const isMerged = merged([
    rec(1, "Things We Lost in the Fire", 240000, { isrcs: ["X1"] }),
    rec(2, "Things We Lost in the Fire (TORN remix)", 323821, { isrcs: ["X1"] }),
  ]);
  assert.equal(isMerged(1, 2), false, "a shared ISRC is catalogue noise here, not identity");
});

/* ── Transitivity is bounded ────────────────────────────────────────── */

test("A merges with B, B does not drag in a conflicting C", () => {
  const recordings = [
    rec(1, "Song", 200000, { isrcs: ["ISRC1"] }),
    rec(2, "Song", 200500, { isrcs: ["ISRC1", "ISRC2"] }),
    rec(3, "Song (live)", 201000, { isrcs: ["ISRC2"] }),
  ];
  const { unitByRecording, rejections } = resolveCoverageUnits(recordings);
  assert.equal(unitByRecording.get(1), unitByRecording.get(2), "the good merge survives");
  assert.notEqual(unitByRecording.get(1), unitByRecording.get(3));
  assert.notEqual(unitByRecording.get(2), unitByRecording.get(3));
  assert.ok(
    rejections.some((r) => r.left === 2 && r.right === 3),
    "the refused edge is recorded, not silently dropped",
  );
});

test("a chain of compatible recordings still merges", () => {
  const isMerged = merged([
    rec(1, "Song", 200000, { isrcs: ["A"] }),
    rec(2, "Song", 200500, { isrcs: ["A", "B"] }),
    rec(3, "Song", 201000, { isrcs: ["B"] }),
  ]);
  assert.equal(isMerged(1, 3), true, "no conflict anywhere in the component");
});

/* ── Determinism and scope ──────────────────────────────────────────── */

test("unit ids are stable and independent of input order", () => {
  const recordings = [
    rec(7, "Song", 200000, { isrcs: ["A"] }),
    rec(3, "Song", 200400, { isrcs: ["A"] }),
    rec(5, "Other", 190000),
  ];
  const forward = resolveCoverageUnits(recordings).unitByRecording;
  const reversed = resolveCoverageUnits([...recordings].reverse()).unitByRecording;
  assert.deepEqual([...forward.entries()].sort(), [...reversed.entries()].sort());
  assert.equal(forward.get(7), 3, "the lowest recording id roots the class");
});

test("recordings outside the requested scope cannot influence the answer", () => {
  const inScope = [
    rec(1, "Song", 200000, { isrcs: ["A"] }),
    rec(2, "Song", 200500, { isrcs: ["A"] }),
  ];
  const scoped = resolveCoverageUnits(inScope);
  // The same two recordings, resolved alongside a large unrelated population.
  const noise = Array.from({ length: 500 }, (_, i) => rec(100 + i, `Noise ${i}`, 180000));
  const wide = resolveCoverageUnits([...inScope, ...noise]);
  assert.equal(
    scoped.unitByRecording.get(1) === scoped.unitByRecording.get(2),
    wide.unitByRecording.get(1) === wide.unitByRecording.get(2),
  );
  assert.equal(scoped.unitByRecording.get(1), wide.unitByRecording.get(1));
});

/* ── Catalog-capability profiles ────────────────────────────────────── */

test("Servarr-minimal facts stay conservative; MB-rich facts may prove more", () => {
  // Servarr shape: no ISRCs exposed. Two same-title takes stay separate when
  // their durations disagree, and merge when everything agrees.
  const servarrConflicting = merged([
    rec(1, "Song", 200000),
    rec(2, "Song", 240000),
  ]);
  assert.equal(servarrConflicting(1, 2), false, "conservative without ISRC evidence");

  const servarrAgreeing = merged([rec(1, "Song", 200000), rec(2, "Song", 200400)]);
  assert.equal(servarrAgreeing(1, 2), true);

  // MB-local shape: the ISRC proves the pair the durations already allowed.
  const mbRich = merged([
    rec(1, "Song", 200000, { isrcs: ["Z1"] }),
    rec(2, "Song", 200400, { isrcs: ["Z1"] }),
  ]);
  assert.equal(mbRich(1, 2), true);

  // ...and never produces a false equivalence the guards forbid.
  const mbRichConflicting = merged([
    rec(1, "Song", 200000, { isrcs: ["Z2"] }),
    rec(2, "Song (live)", 200400, { isrcs: ["Z2"] }),
  ]);
  assert.equal(mbRichConflicting(1, 2), false);
});

/* ── Editions of one album ──────────────────────────────────────────── */

const onAlbum = (editionIds: number[], extra: Partial<CoverageRecording> = {}): Partial<CoverageRecording> =>
  ({ artists: ["Artist 1"], albumIds: [10], editionIds, ...extra });

test("one song on two editions of an album is one song, some seconds longer or not", () => {
  // Dire Straits, Making Movies and Communiqué, as the online catalog has them.
  const same = merged([
    rec(1, "Skateaway", 379000, onAlbum([101])),
    rec(2, "Skateaway", 400000, onAlbum([102])),
    rec(3, "Single\u2010Handed Sailor", 252000, onAlbum([201])),
    rec(4, "Single Handed Sailor", 283000, onAlbum([202])),
    rec(5, "Why Worry", null, onAlbum([101])),
    rec(6, "Why Worry?", 511000, onAlbum([102])),
  ]);
  assert.equal(same(1, 2), true);
  assert.equal(same(3, 4), true);
  assert.equal(same(5, 6), true, "a length MusicBrainz does not know is no difference");
});

test("two editions that call a track the same have one song there, whatever the recordings are called", () => {
  // Amy Winehouse, Frank: the remaster and the Dolby Atmos mix.
  const flying = { trackTitles: ["You Sent Me Flying / Cherry"] };
  const same = merged([
    rec(1, "You Sent Me Flying (Cherry)", 410000, onAlbum([101], flying)),
    rec(2, "You Sent Me Flying / Cherry", 410500, onAlbum([102], flying)),
    rec(3, "You Sent Me Flying", 230000, onAlbum([103], flying)),
    rec(4, "Rumbleseat", 180000, onAlbum([101], { trackTitles: ["Rumbleseat", "Rumble Seat"] })),
    rec(5, "Rumble Seat", 179000, onAlbum([102], { trackTitles: ["Rumble Seat"] })),
    rec(6, "Rumble Seat (instrumental)", 179000, onAlbum([103], { trackTitles: ["Rumble Seat"] })),
    rec(7, "Whatever Happens (Sentient version)", 296000, onAlbum([101], { trackTitles: ["Whatever Happens"] })),
    rec(8, "Whatever Happens", 296120, onAlbum([102], { trackTitles: ["Whatever Happens"], artists: ["Artist 2"] })),
  ]);
  assert.equal(same(1, 2), true);
  assert.equal(same(2, 3), false, "another length is another cut");
  assert.equal(same(4, 5), true);
  assert.equal(same(5, 6), false, "the recording says it is another version");
  assert.equal(same(7, 8), true, "named after the album it is on");
});

test("an album that has both versions itself says they differ", () => {
  // Brothers in Arms (40th anniversary): the studio album and a live disc, same titles.
  const same = merged([
    rec(1, "Walk of Life", 252000, onAlbum([101, 102])),
    rec(2, "Walk of Life", 263000, onAlbum([102])),
    rec(3, "Walk of Life", 262000, onAlbum([103])),
  ]);
  assert.equal(same(1, 2), false);
  assert.equal(same(2, 3), true);
});

test("a live album is one album, whether or not it writes (live) after every title", () => {
  const same = merged([
    rec(1, "Solid Rock", 286000, onAlbum([101])),
    rec(2, "Solid Rock (live)", 286000, onAlbum([102])),
    rec(3, "Solid Rock (live)", 310000, onAlbum([103])),
    rec(4, "Solid Rock (remix)", 286000, onAlbum([104])),
  ]);
  assert.equal(same(1, 2), true);
  assert.equal(same(1, 4), false);
});

test("the same title by another artist, or on another album, stays apart", () => {
  const same = merged([
    rec(1, "Hallelujah", 240000, onAlbum([101])),
    rec(2, "Hallelujah", 255000, onAlbum([102], { artists: ["Artist 2"] })),
    rec(3, "Hallelujah", 255000, onAlbum([301], { albumIds: [30] })),
  ]);
  assert.equal(same(1, 2), false);
  assert.equal(same(1, 3), false);
});

test("the closest length is matched first, so an exact twin is never left over", () => {
  // Bastille's survivin': the Atmos take of 4:07 lost to a 3:10 single with a lower id.
  const same = merged([
    rec(1, "survivin", 247259),
    rec(2, "survivin", 190000, { observedLengthsMs: [245000] }),
    rec(3, "survivin", 247259),
  ]);
  assert.equal(same(1, 3), true);
});

test("a recording without a length is the only other one of that name", () => {
  const same = merged([
    rec(1, "Water of Love", 325000, { albumIds: [1], artists: ["Artist 1"] }),
    rec(2, "Water of Love", null, { artists: ["Artist 1"] }),
    rec(3, "Sultans of Swing", 350000, { albumIds: [1], artists: ["Artist 1"] }),
    rec(4, "Sultans of Swing", 797000, { albumIds: [2], artists: ["Artist 1"] }),
    rec(5, "Sultans of Swing", null, { artists: ["Artist 1"] }),
    rec(6, "Water of Love (live)", null, { artists: ["Artist 1"] }),
    rec(7, "Water of Love", null, { artists: ["Artist 2"] }),
  ]);
  assert.ok(same(1, 2));
  assert.ok(!same(5, 3) && !same(5, 4), "two candidates: nobody knows which");
  assert.ok(!same(6, 1), "another version");
  assert.ok(!same(7, 1), "another artist");
});

test("a shorter version on a single is a duplicate only when asked for", () => {
  const recordings = [
    rec(1, "Skateaway", 400000, { albumIds: [1] }),
    rec(2, "Skateaway", 290000),
    rec(3, "Pompeii MMXXIII", 336000, { albumIds: [2] }),
    rec(4, "Pompeii MMXXIII (Edit)", 187000),
    rec(5, "Brothers in Arms", 413000, { albumIds: [3] }),
    rec(6, "Brothers in Arms", 516000, { albumIds: [4] }),
    rec(7, "Brothers in Arms (short version)", 366000),
    rec(8, "Overjoyed", 206000, { albumIds: [5] }),
    rec(9, "Overjoyed (Yeasayer remix)", 150000),
    rec(10, "Glory", 200000, { albumIds: [6] }),
    rec(11, "Glory", 260000),
    rec(12, "Solid Rock", 199000, { albumIds: [1] }),
    rec(13, "Solid Rock", 150000, { albumIds: [7] }),
  ];
  const unitsWith = (options: { singleVersionsAreDuplicates?: boolean }) => {
    const { unitByRecording } = resolveCoverageUnits(recordings, options);
    return (a: number, b: number) => unitByRecording.get(a) === unitByRecording.get(b);
  };
  assert.ok(!unitsWith({})(1, 2));

  const same = unitsWith({ singleVersionsAreDuplicates: true });
  assert.ok(same(1, 2));
  assert.ok(same(3, 4));
  assert.ok(same(7, 5) && !same(7, 6), "the closest longer version");
  assert.ok(!same(8, 9), "a remix");
  assert.ok(!same(10, 11), "longer than the album version");
  assert.ok(!same(12, 13), "on another album, not only on a single");
});

/* ── What MusicBrainz says about a version, from the real catalogue ──── */

test("two concerts are two performances, however alike in length", () => {
  const same = merged([
    rec(1, "Bohemian Rhapsody", 318000, says("live, 1986-07-27: Népstadion, Budapest, Hungary")),
    rec(2, "Bohemian Rhapsody", 318000, says("live, 1977-05-12")),
    rec(3, "Bohemian Rhapsody", 320000, says("live, 1985: Japan")),
    rec(4, "Bohemian Rhapsody", 318000, says("live, 1986\u201007\u201027: Budapest")),
    rec(5, "Sultans of Swing (live at the Royal Albert Hall)", 400000),
    rec(6, "Sultans of Swing (live in Paris)", 400500),
    rec(7, "It Ain't Me, Babe", 220000, says("1974-02-11, evening show: Coliseum, Oakland, CA, USA")),
    rec(8, "It Ain't Me, Babe", 220000, says("1974-02-11, afternoon show: Coliseum, Oakland, CA, USA")),
  ]);
  assert.ok(!same(1, 2) && !same(1, 3) && !same(2, 3), "another day");
  assert.ok(same(1, 4), "one day, written in two ways");
  assert.ok(!same(5, 6), "another hall");
  assert.ok(!same(7, 8), "another show on one day");
});

test("a comment with only a concert's date is a live version", () => {
  const same = merged([
    rec(1, "Highway 61 Revisited", 210000),
    rec(2, "Highway 61 Revisited", 210000, says("1974-02-11, evening show: Coliseum, Oakland, CA, USA")),
    rec(3, "Highway 61 Revisited (London, Wembley Stadium 7.7 1984)", 210000),
    rec(4, "So What", 565000, says("studio, 1959-03-02: Columbia Studios, New York, NY, US")),
    rec(5, "So What", 565000),
  ]);
  assert.ok(!same(1, 2) && !same(1, 3));
  assert.ok(same(4, 5), "the date of a studio recording is no concert");
});

test("vocals only, a backing track and another take are not the song", () => {
  const same = merged([
    rec(1, "God Only Knows", 170000),
    rec(2, "God Only Knows (vocal Only)", 170000),
    rec(3, "God Only Knows (stereo backing track)", 170000),
    rec(4, "Strawberry Fields Forever (take 4)", 180000),
    rec(5, "Strawberry Fields Forever (take 7)", 180000),
    rec(6, "Strawberry Fields Forever", 180000),
  ]);
  assert.equal(new Set([1, 2, 3].map((id) => [1, 2, 3].find((other) => same(id, other)))).size, 3);
  assert.ok(!same(4, 5) && !same(4, 6));
});

test("a remaster and the original mix are the song, a new mix is another version", () => {
  const same = merged([
    rec(1, "A Day in the Life", 335000, says("original stereo studio mix")),
    rec(2, "A Day in the Life (Remastered 2009)", 337000),
    rec(3, "A Day in the Life", 336000, says("2017 stereo remix")),
    rec(4, "A Day in the Life (2022 mix)", 336000),
    rec(5, "Money for Nothing", 506000),
    rec(6, "Money for Nothing", 506000, says("2022 remaster")),
    rec(7, "Baianá", 200000),
    rec(8, "Baianá (Original Mix)", 200000),
    rec(9, "Baianá (club mix)", 200000),
  ]);
  assert.ok(same(1, 2) && same(5, 6) && same(7, 8));
  assert.ok(!same(1, 3) && !same(3, 4) && !same(7, 9));
});

test("mono and stereo are two versions where MusicBrainz knows both", () => {
  const recordings = [
    rec(1, "Lucifer Sam", 187000, says("original stereo mix")),
    rec(2, "Lucifer Sam", 187000, says("original mono mix")),
    rec(3, "Lucifer Sam", 187000),
    rec(4, "Paralyzed", 144000),
    rec(5, "Paralyzed", 144000, says("mono")),
    rec(6, "Do It Again", 139000, says("mono/rechannelled stereo")),
    rec(7, "Do It Again", 139000),
  ];
  const same = merged(recordings);
  assert.ok(!same(1, 2));
  assert.ok(same(1, 3), "the one that says nothing is the stereo one");
  assert.ok(same(4, 5), "a song of which only a mono recording is known by name");
  assert.ok(same(6, 7), "one recording that was sold as both");

  const { unitByRecording } = resolveCoverageUnits(recordings, { unsureIsDifferent: true });
  assert.notEqual(unitByRecording.get(4), unitByRecording.get(5), "unsure is different when files are at stake");
});

test("one title of two artists is two songs, unless a mix album credits the DJ", () => {
  const recordings = [
    rec(1, "Milestones", 344000, { artists: ["Miles Davis"] }),
    rec(2, "Milestones", 345000, { artists: ["Bill Evans Trio"] }),
    rec(3, "Milestones", 344000, { artists: ["John Coltrane", "Miles Davis Quintet"] }),
    rec(4, "Right Away", 215000, { artists: ["Rodg"] }),
    rec(5, "Right Away", 215000, { artists: ["Armin van Buuren"] }),
  ];
  const same = merged(recordings);
  assert.ok(!same(1, 2));
  assert.ok(same(1, 3) && same(4, 5));

  const { unitByRecording } = resolveCoverageUnits(recordings, { unsureIsDifferent: true });
  assert.notEqual(unitByRecording.get(4), unitByRecording.get(5), "unsure is different when files are at stake");
});

test("another remixer's mix and a version with a name of its own are not the song", () => {
  const same = merged([
    rec(1, "Blue Fear (Eelke Kleijn Day mix)", 216000),
    rec(2, "Blue Fear (Eelke Kleijn Night mix)", 216000),
    rec(3, "Blue Fear - Eelke Kleijn Night Mix", 216000),
    rec(4, "Strangers When We Meet", 300000),
    rec(5, "Strangers When We Meet (Buddha version)", 299000),
    rec(6, "Strangers When We Meet", 300000, says("5:00 album version")),
    rec(7, "Darlin’ (track and background vocals)", 134000),
    rec(8, "Darlin’", 134000),
  ]);
  assert.ok(!same(1, 2) && same(2, 3));
  assert.ok(!same(4, 5) && same(4, 6));
  assert.ok(!same(7, 8));
});

test("a song without a known length is not certain enough to delete a file for", () => {
  const recordings = [rec(1, "Water of Love", 325000), rec(2, "Water of Love", null)];
  assert.ok(merged(recordings)(1, 2));
  const { unitByRecording } = resolveCoverageUnits(recordings, { unsureIsDifferent: true });
  assert.notEqual(unitByRecording.get(1), unitByRecording.get(2));
});

test("a hit on one collection after another is the song of the artist's own release", () => {
  const on = (foundOn: CoverageRecording["foundOn"], extra: Partial<CoverageRecording> = {}): Partial<CoverageRecording> => ({ foundOn, ...extra });
  const isSame = merged([
    rec(1, "Mean Streak", 120000, on("own release")),
    rec(2, "Mean Streak", 117000, on("compilation")),
    rec(3, "Mean Streak (1998 remaster)", 124000, on("compilation")),
    rec(4, "Mean Streak", 109000, on("compilation")),
    rec(5, "Bossa Nova Baby", 126000, on("own release")),
    rec(6, "Bossa Nova Baby (alternate)", 130000, on("compilation")),
    rec(7, "Mean Streak", 125000, on("own release")),
    rec(8, "Rock & Roll Juvenile", 168000, on("own release")),
    rec(9, "Rock 'n' Roll Juvenile", 163000, on("compilation")),
    rec(10, "Living Doll", 160000, on("own release")),
    rec(11, "Living Doll", 165000, on("live album")),
  ]);
  assert.ok(isSame(1, 2), "a few seconds shorter");
  assert.ok(isSame(3, 7), "the closest length counts");
  assert.ok(!isSame(1, 7), "two own releases stay two songs");
  assert.ok(!isSame(1, 4), "a tenth shorter is another version");
  assert.ok(!isSame(5, 6), "a version that has a name");
  assert.ok(!isSame(10, 11), "a concert");
  assert.ok(isSame(8, 9), "two spellings");
});

test("without a release of its own a song on collections is one song", () => {
  const isSame = merged([
    rec(1, "Kaya", 148000, { foundOn: "compilation" }),
    rec(2, "Kaya", 152000, { foundOn: "compilation" }),
    rec(3, "Kaya", 155000, { foundOn: "compilation" }),
    rec(4, "Kaya", 170000, { foundOn: "compilation" }),
  ]);
  assert.ok(isSame(1, 2) && isSame(2, 3));
  assert.ok(!isSame(1, 4) && !isSame(3, 4));
});

test("a compilation does not fill a hole in an album, but its copy goes when curation leaves it", () => {
  const units = (options: CoverageOptions) => {
    const { unitByRecording } = resolveCoverageUnits([
      rec(1, "Mean Streak", 120000, { foundOn: "own release" }),
      rec(2, "Mean Streak", 117000, { foundOn: "compilation" }),
      rec(3, "Mean Streak", null, { foundOn: "compilation" }),
    ], options);
    return [1, 2, 3].map((id) => unitByRecording.get(id));
  };
  assert.deepEqual(units({ unsureIsDifferent: true }), [1, 2, 3]);
  assert.deepEqual(units({ unsureIsDifferent: true, sameSongAcrossReleases: true }), [1, 1, 3], "no length is still no reason");
});

test("one track that says rerecorded is enough, one that says live is not", () => {
  const titled = (...titles: string[]) => titleWithVersion("True Fine Mama", null, titles);
  assert.equal(titled("True Fine Mama", "True, Fine Mama (rerecorded)"), "True, Fine Mama (rerecorded)");
  assert.equal(titled("True Fine Mama", "True Fine Mama (live)"), "True Fine Mama");
});

test("one place on two editions of an album is one song, with a wrong length or another spelling", () => {
  const cargo = (editionIds: number[], place: string): Partial<CoverageRecording> => ({ editionIds, albumIds: [7], albumPlaces: [place] });
  const isSame = merged([
    rec(1, "Settle Down My Boy", 210000, cargo([1], "7 disc 1 track 3")),
    rec(2, "Settle Down My Boy", 250000, cargo([2], "7 disc 1 track 3")),
    rec(3, "Wild Ones", 243000, cargo([1], "7 disc 1 track 6")),
    rec(4, "The Wild Ones", 243000, cargo([2], "7 disc 1 track 6")),
    rec(5, "Upstairs in My House", 200000, cargo([1], "7 disc 1 track 7")),
    rec(6, "Upstairs in My House", 240000, cargo([2], "7 disc 2 track 1")),
    rec(7, "High Wire", 180000, cargo([1], "7 disc 1 track 8")),
    rec(8, "I Like To", 180000, cargo([2], "7 disc 1 track 8")),
    rec(9, "It's a Mistake", 270000, cargo([1], "7 disc 1 track 9")),
    rec(10, "It's a Mistake (live)", 272000, cargo([2], "7 disc 1 track 9")),
  ]);
  assert.ok(isSame(1, 2) && isSame(3, 4));
  assert.ok(!isSame(5, 6), "another place");
  assert.ok(!isSame(7, 8), "another song");
  assert.ok(!isSame(9, 10), "another performance");
});

test("a unit is live, a demo or a remix when all of its recordings are", () => {
  const { unitsOfKind } = resolveCoverageUnits([
    rec(1, "Fire", 200000),
    rec(2, "Fire (live)", 230000),
    rec(3, "War", 210000, says("live, 1985-09-30: Los Angeles Memorial Coliseum")),
    rec(4, "Fire (demo)", 180000),
    rec(5, "Fire (Arthur Baker remix)", 390000),
    rec(6, "Fire (2015 remaster)", 200500),
    rec(7, "Live Forever", 276000),
  ]);
  assert.deepEqual([...unitsOfKind.live], [2, 3]);
  assert.deepEqual([...unitsOfKind.demo], [4]);
  assert.deepEqual([...unitsOfKind.remix], [5]);
});

test("a concert version that is as long as the studio version is another performance", () => {
  const on = (editionId: number, foundOn: CoverageRecording["foundOn"]): Partial<CoverageRecording> =>
    ({ editionIds: [editionId], albumIds: [7], foundOn });
  const studio = rec(1, "Who Wants to Live Forever", 316000, on(1, "own release"));
  const wembley = rec(2, "Who Wants to Live Forever", 316200, { ...on(2, "own release"), ...says("live, 1986-07-12: Wembley Stadium, London, UK") });
  assert.ok(!merged([studio, wembley])(1, 2));
  assert.ok(merged([{ ...studio, foundOn: "live album" }, { ...wembley, foundOn: "live album" }])(1, 2), "an edition of a live album that does not write it down");
});

test("same place on two editions allows a missing remix/mix qualifier when titles hold each other within 2s", () => {
  const asot = (editionId: number, place: string): Partial<CoverageRecording> =>
    ({ editionIds: [editionId], albumIds: [4134], albumPlaces: [place], foundOn: "own release" });
  const isSame = merged([
    rec(1, "Losing My Mind (Paul van Dyk remix)", 215000, asot(9278, "4134 disc 1 track 5")),
    rec(2, "Losing My Mind", 215001, asot(9279, "4134 disc 1 track 5")),
    rec(3, "Follow Me (Club mix)", 240000, asot(9278, "4134 disc 1 track 6")),
    rec(4, "Follow Me", 241500, asot(9279, "4134 disc 1 track 6")),
    rec(5, "In and Out of Love (Push remix)", 230000, { ...asot(9278, "4134 disc 1 track 7"), ...says("part of 'A State of Trance 2024' DJ-mix") }),
    rec(6, "In and Out of Love", 230001, { ...asot(9279, "4134 disc 1 track 7"), ...says("part of 'A State of Trance 2024' DJ-mix") }),
    rec(7, "Hold On (acoustic)", 200000, asot(9278, "4134 disc 1 track 8")),
    rec(8, "Hold On", 200001, asot(9279, "4134 disc 1 track 8")),
    rec(9, "Blah (Ferry Corsten remix)", 215000, asot(9280, "4134 disc 1 track 5")),
    rec(10, "Too Far (Paul van Dyk remix)", 215000, asot(9278, "4134 disc 1 track 9")),
    rec(11, "Too Far", 217500, asot(9279, "4134 disc 1 track 9")),
    rec(12, "Moved (Paul van Dyk remix)", 215000, asot(9278, "4134 disc 1 track 10")),
    rec(13, "Moved", 215001, asot(9279, "4134 disc 1 track 11")),
    rec(14, "Concert Song (live)", 210000, asot(9278, "4134 disc 1 track 12")),
    rec(15, "Concert Song", 210001, asot(9279, "4134 disc 1 track 12")),
  ]);
  assert.ok(isSame(1, 2), "missing (X remix) at same place within 1ms");
  assert.ok(isSame(3, 4), "missing (Club mix) at same place within 1500ms");
  assert.ok(isSame(5, 6), "missing (X remix) on DJ-mix twins");
  assert.ok(!isSame(7, 8), "acoustic vs studio stays distinct");
  assert.ok(!isSame(10, 11), "gap > 2000ms stays distinct");
  assert.ok(!isSame(12, 13), "different places stay distinct");
  assert.ok(!isSame(14, 15), "live vs studio stays distinct");
  assert.ok(!isSame(1, 9), "unrelated titles stay distinct");

  const differentRemixers = merged([
    rec(1, "Losing My Mind (Paul van Dyk remix)", 215000, asot(9278, "4134 disc 1 track 5")),
    rec(2, "Losing My Mind (Ferry Corsten remix)", 215000, asot(9281, "4134 disc 1 track 5")),
  ]);
  assert.ok(!differentRemixers(1, 2), "different remixers stay distinct");
});

test("MusicBrainz 'part of ... DJ-mix' disambiguation boilerplate does not cause false occasion conflicts", () => {
  const isSame = merged([
    rec(1, "Right Away", 215000, says("part of 'A State of Trance 2024' DJ-mix")),
    rec(2, "Right Away", 215001, says("Part of \"A State of Trance, Year Mix 2023\" dj mix")),
    rec(3, "Blue Fear (Eelke Kleijn Day mix)", 216000, says("part of 'ASOT 2024' DJ-mix")),
    rec(4, "Blue Fear (Eelke Kleijn Night mix)", 216000, says("part of 'ASOT 2024' DJ-mix")),
    rec(5, "Shivers", 205000, says("part of 'ASOT 2024' DJ-mix; live, 2024-03-01: Amsterdam")),
    rec(6, "Shivers", 205000, says("part of 'ASOT 2024' DJ-mix; live, 2023-10-15: London")),
  ]);
  assert.ok(isSame(1, 2), "different DJ-mix release names do not conflict");
  assert.ok(!isSame(3, 4), "different mix qualifiers still conflict");
  assert.ok(!isSame(5, 6), "different concert dates alongside boilerplate still conflict");
});
