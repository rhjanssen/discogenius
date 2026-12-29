import assert from "node:assert/strict";
import test from "node:test";
import {
  curateLibraryReleases,
  editionTitleMatchesAlbum,
  markFlattenedMasters,
  selectRepresentativeEdition,
  type CurationEditionCandidate,
} from "./library-curation-planner.js";

function candidate(
  releaseGroupId: number,
  editionId: number,
  units: number[],
  overrides: Partial<CurationEditionCandidate> = {},
): CurationEditionCandidate {
  return {
    releaseGroupId,
    editionId,
    attainableUnitIds: new Set(units),
    statusRank: 2,
    medium: "digital",
    preferredCountry: true,
    mediaCount: 1,
    releaseDate: "2020-01-01",
    releaseTypeRank: 0,
    secondaryTypeRank: 0,
    hasUsablePlan: true,
    planExplicitPreferenceRank: 1,
    editionExplicitPreferenceRank: 1,
    planQualityRank: 0,
    protected: false,
    existingRepresentative: false,
    ...overrides,
  };
}

test("a same-titled edition beats a foreign-titled superset", () => {
  assert.equal(editionTitleMatchesAlbum("HIT ME HARD AND SOFT", "HIT ME HARD AND SOFT"), true);
  assert.equal(editionTitleMatchesAlbum("HIT ME HARD AND SOFT (Deluxe)", "HIT ME HARD AND SOFT"), true);
  assert.equal(editionTitleMatchesAlbum("ヒット・ミー・ハード・アンド・ソフト", "HIT ME HARD AND SOFT"), false);
  assert.equal(editionTitleMatchesAlbum("", "HIT ME HARD AND SOFT"), false);

  const english = candidate(1, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], {
    albumTitleMatch: true,
    releaseDate: "2024-05-17",
  });
  const japanese = candidate(1, 11, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], {
    albumTitleMatch: false,
    releaseDate: "2025-08-01",
  });
  const result = curateLibraryReleases([japanese, english], false);
  assert.equal(result.representativeEditionIdByReleaseGroup.get(1), 10);
});

test("1. Exactly one representative per release group before gap fill", () => {
  const c1 = candidate(1, 101, [1, 2, 3]);
  const c2 = candidate(1, 102, [1, 2, 3, 4]); // Extra track
  const result = curateLibraryReleases([c1, c2], false);
  assert.equal(result.representativeEditionIdByReleaseGroup.size, 1);
  assert.equal(result.representativeEditionIdByReleaseGroup.get(1), 102);
});

test("2. Unit-equal peers collapse deterministically", () => {
  const worse = candidate(1, 10, [1, 2], { statusRank: 1 });
  const better = candidate(1, 11, [1, 2], { statusRank: 2 });
  const rep = selectRepresentativeEdition([worse, better]);
  assert.equal(rep?.editionId, 11);
});

test("3. Protected zero-unit edition survives", () => {
  const zeroUnitProtected = candidate(1, 101, [], { protected: true });
  const album = candidate(2, 201, [1, 2]);
  const result = curateLibraryReleases([zeroUnitProtected, album], true);
  assert.ok(result.selectedEditionIds.includes(101));
  assert.ok(result.selectedEditionIds.includes(201));
});

test("4. Super Deluxe extras already present on another representative do not add a supplemental edition", () => {
  // RG 1 album covers units [1, 2, 3, 4]
  // RG 2 album covers units [1, 2, 5]
  // RG 1 super deluxe edition (edition 102) has units [1, 2, 3, 5] — extra 5 is already on RG 2
  const rg1Album = candidate(1, 101, [1, 2, 3, 4]);
  const rg1SuperDeluxe = candidate(1, 102, [1, 2, 3, 5]);
  const rg2Album = candidate(2, 201, [1, 2, 5]);

  const result = curateLibraryReleases([rg1Album, rg1SuperDeluxe, rg2Album], true);
  assert.equal(result.representativeEditionIdByReleaseGroup.get(1), 101);
  assert.equal(result.representativeEditionIdByReleaseGroup.get(2), 201);
  assert.equal(result.supplementalEditionIds.length, 0);
});

test("5. Three overlapping secondaries where one covers all novel units select only that one", () => {
  // Rep covers [1, 2]
  // Novel units are [3, 4]
  // Secondary A covers [3]
  // Secondary B covers [4]
  // Secondary C covers [3, 4] -> should pick only Secondary C
  const rep = candidate(1, 101, [1, 2]);
  const secA = candidate(2, 201, [3], { releaseTypeRank: 1 });
  const secB = candidate(3, 301, [4], { releaseTypeRank: 1 });
  const secC = candidate(4, 401, [3, 4], { releaseTypeRank: 1 });

  const result = curateLibraryReleases([rep, secA, secB, secC], true);
  assert.ok(result.selectedEditionIds.includes(401));
  assert.ok(!result.selectedEditionIds.includes(201));
  assert.ok(!result.selectedEditionIds.includes(301));
});

test("6. Complementary secondaries both remain", () => {
  const rep = candidate(1, 101, [1, 2]);
  const secA = candidate(2, 201, [3], { releaseTypeRank: 1 });
  const secB = candidate(3, 301, [4], { releaseTypeRank: 1 });

  const result = curateLibraryReleases([rep, secA, secB], true);
  assert.ok(result.selectedEditionIds.includes(201));
  assert.ok(result.selectedEditionIds.includes(301));
});

test("7. Input order does not change any output field", () => {
  const c1 = candidate(1, 101, [1, 2, 3]);
  const c2 = candidate(2, 201, [4, 5]);
  const c3 = candidate(3, 301, [2, 6], { releaseTypeRank: 2 });

  const res1 = curateLibraryReleases([c1, c2, c3], true);
  const res2 = curateLibraryReleases([c3, c1, c2], true);

  assert.deepEqual(res1.selectedEditionIds, res2.selectedEditionIds);
  assert.deepEqual(res1.supplementalEditionIds, res2.supplementalEditionIds);
  assert.deepEqual(
    [...res1.representativeEditionIdByReleaseGroup],
    [...res2.representativeEditionIdByReleaseGroup],
  );
});

test("8. Redundancy disabled preserves one representative for a covered Single release group", () => {
  const album = candidate(1, 101, [1, 2, 3]);
  const single = candidate(2, 201, [1], { releaseTypeRank: 2 }); // Single fully covered by album

  const result = curateLibraryReleases([album, single], false);
  assert.deepEqual(result.selectedEditionIds, [101, 201]);
});

test("9. Redundancy enabled drops that covered Single", () => {
  const album = candidate(1, 101, [1, 2, 3]);
  const single = candidate(2, 201, [1], { releaseTypeRank: 2 });

  const result = curateLibraryReleases([album, single], true);
  assert.deepEqual(result.selectedEditionIds, [101]);
});

test("10. Unique Single remains", () => {
  const album = candidate(1, 101, [1, 2, 3]);
  const single = candidate(2, 201, [1, 99], { releaseTypeRank: 2 }); // Has unique unit 99

  const result = curateLibraryReleases([album, single], true);
  assert.deepEqual(result.selectedEditionIds, [101, 201]);
});

test("11. Album is never removed in favour of a Single", () => {
  // Single covers [1, 2, 3, 4]
  // Album covers [1, 2, 3]
  // Single has more units, but Album has releaseTypeRank = 0 vs Single releaseTypeRank = 2.
  const album = candidate(1, 101, [1, 2, 3], { releaseTypeRank: 0 });
  const single = candidate(2, 201, [1, 2, 3, 4], { releaseTypeRank: 2 });

  const result = curateLibraryReleases([album, single], true);
  assert.ok(result.selectedEditionIds.includes(101), "Album must not be dropped for a Single");
});

test("12. Compilation superset cannot replace studio albums", () => {
  const album1 = candidate(1, 101, [1, 2], { releaseTypeRank: 0, secondaryTypeRank: 0 });
  const album2 = candidate(2, 201, [3, 4], { releaseTypeRank: 0, secondaryTypeRank: 0 });
  const compilation = candidate(3, 301, [1, 2, 3, 4], { releaseTypeRank: 0, secondaryTypeRank: 3 }); // compilation

  const result = curateLibraryReleases([album1, album2, compilation], true);
  assert.ok(result.selectedEditionIds.includes(101));
  assert.ok(result.selectedEditionIds.includes(201));
  assert.ok(!result.selectedEditionIds.includes(301));
});

test("13. Unique compilation/demo remains when required", () => {
  const album = candidate(1, 101, [1, 2]);
  const compilation = candidate(2, 201, [1, 2, 5], { secondaryTypeRank: 3 }); // Unique unit 5

  const result = curateLibraryReleases([album, compilation], true);
  assert.deepEqual(result.selectedEditionIds, [101, 201]);
});

test("14. Representative removed but same-group supplemental survives and is promoted", () => {
  // RG 1 Edition 101 (representative) has unit [1]
  // RG 1 Edition 102 has unit [1, 2]
  // RG 2 Album 201 has unit [1]
  // If Edition 101 is pruned as redundant to RG 2, Edition 102 survives and becomes representative of RG 1
  const rep101 = candidate(1, 101, [1], { releaseTypeRank: 1 }); // EP
  const supp102 = candidate(1, 102, [1, 2], { releaseTypeRank: 0 }); // Album
  const album201 = candidate(2, 201, [1], { releaseTypeRank: 0 });

  const result = curateLibraryReleases([rep101, supp102, album201], true);
  assert.equal(result.representativeEditionIdByReleaseGroup.get(1), 102);
});

test("15. Protected/manual/locked candidates are never pruned", () => {
  const album = candidate(1, 101, [1, 2]);
  const protectedSingle = candidate(2, 201, [1], { releaseTypeRank: 2, protected: true });

  const result = curateLibraryReleases([album, protectedSingle], true);
  assert.ok(result.selectedEditionIds.includes(201));
});

test("16. Every returned release group has exactly one representative", () => {
  const c1 = candidate(1, 101, [1, 2]);
  const c2 = candidate(2, 201, [3, 4]);
  const result = curateLibraryReleases([c1, c2], true);
  assert.equal(result.representativeEditionIdByReleaseGroup.size, result.selectedReleaseGroupIds.length);
  for (const rgId of result.selectedReleaseGroupIds) {
    assert.ok(result.representativeEditionIdByReleaseGroup.has(rgId));
  }
});

test("17. Every selectedEditionId appears in decisions", () => {
  const c1 = candidate(1, 101, [1, 2]);
  const c2 = candidate(2, 201, [1, 3], { releaseTypeRank: 1 });
  const result = curateLibraryReleases([c1, c2], true);
  assert.equal(result.decisions.length, result.selectedEditionIds.length);
  const decisionIds = result.decisions.map((d) => d.editionId).sort((a, b) => a - b);
  assert.deepEqual(decisionIds, result.selectedEditionIds);
});

test("18. Supplemental contributedUnitIds are non-empty unless the edition is protected", () => {
  const album = candidate(1, 101, [1, 2]);
  const supp = candidate(1, 201, [1, 3], { releaseTypeRank: 1 }); // Supplemental contributing unit 3
  const result = curateLibraryReleases([album, supp], true);

  const suppDecision = result.decisions.find((d) => d.editionId === 201);
  assert.equal(suppDecision?.role, "supplemental");
  assert.ok(suppDecision?.contributedUnitIds.length > 0);
  assert.deepEqual(suppDecision?.contributedUnitIds, [3]);
});

// Robert's wish: compilations only fill gaps. A greatest-hits release whose
// songs all exist on the artist's own albums is not kept, even when it is the
// only way to get some song in one release; and it never pushes an original out.
test("original discography: a compilation is only a gap filler", () => {
  const album = candidate(1, 101, [1, 2, 3]);
  const deluxe = candidate(1, 102, [1, 2, 3, 4]); // bonus track 4
  const single = candidate(2, 201, [5], { releaseTypeRank: 2 });
  const hits = candidate(3, 301, [1, 4, 5], { secondaryTypeRank: 3 });
  const rarities = candidate(4, 401, [1, 6], { secondaryTypeRank: 3 }); // unreleased demo 6

  const result = curateLibraryReleases([album, deluxe, single, hits, rarities], true, "original_discography");
  assert.ok(result.selectedEditionIds.includes(102), "the deluxe edition delivers the bonus track");
  assert.ok(result.selectedEditionIds.includes(201), "the single is not replaced by a compilation");
  assert.ok(!result.selectedEditionIds.includes(301), "greatest hits adds nothing original releases lack");
  assert.ok(result.selectedEditionIds.includes(401), "rarities compilation fills the demo gap");
  assert.deepEqual([...result.attainableUnitIds].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
});

test("original discography: a compilation leaves when a single and other compilations have its songs", () => {
  const compilation = { secondaryTypeRank: 3 };
  const single = candidate(1, 101, [5], { releaseTypeRank: 2 });
  const hits = candidate(2, 201, [5, 10, 11, 12], compilation);
  const rarities = [candidate(3, 301, [10, 11, 20], compilation), candidate(4, 401, [12, 21], compilation)];
  const others = Array.from({ length: 20 }, (_, i) => candidate(10 + i, 1000 + i, [100 + i], compilation));

  const { selectedEditionIds } = curateLibraryReleases([single, hits, ...rarities, ...others], true, "original_discography");
  assert.deepEqual(selectedEditionIds.filter((id) => id < 1000), [101, 301, 401]);
});

test("original discography is the default policy", () => {
  const single = candidate(2, 201, [5], { releaseTypeRank: 2 });
  const album = candidate(1, 101, [1, 2]);
  const hits = candidate(3, 301, [1, 2, 5, 9], { secondaryTypeRank: 3 });
  const repeatedAlbum = candidate(4, 401, [5, 9]);
  // hits has to stay for unit 9, so the single adds nothing; an album always stays
  assert.deepEqual(curateLibraryReleases([album, single, hits], true).selectedEditionIds, [101, 301]);
  assert.deepEqual(curateLibraryReleases([album, single, hits, repeatedAlbum], true).selectedEditionIds, [101, 401]);
});

test("fewest albums: a compilation may replace the releases it repeats", () => {
  const single1 = candidate(1, 101, [1], { releaseTypeRank: 2 });
  const single2 = candidate(2, 201, [2], { releaseTypeRank: 2 });
  const single3 = candidate(3, 301, [3], { releaseTypeRank: 2 });
  const hits = candidate(4, 401, [1, 2, 3], { secondaryTypeRank: 3 });

  const fewest = curateLibraryReleases([single1, single2, single3, hits], true, "fewest_albums");
  assert.deepEqual(fewest.selectedEditionIds, [401]);
  const original = curateLibraryReleases([single1, single2, single3, hits], true, "original_discography");
  assert.deepEqual(original.selectedEditionIds, [101, 201, 301]);
});

test("a clearly flatter master loses from another edition with the same music, a small difference does not count", () => {
  const chosen = (...editions: CurationEditionCandidate[]) => {
    markFlattenedMasters(editions);
    return selectRepresentativeEdition(editions)!.editionId;
  };
  const older = { releaseDate: "1985-01-01" };
  assert.equal(chosen(candidate(1, 1, [1, 2], { ...older, dynamicsDb: 8 }), candidate(1, 2, [1, 2], { dynamicsDb: 13 })), 2);
  assert.equal(chosen(candidate(1, 1, [1, 2], { ...older, dynamicsDb: 11 }), candidate(1, 2, [1, 2], { dynamicsDb: 13 })), 1);
  assert.equal(chosen(candidate(1, 1, [1, 2], older), candidate(1, 2, [1, 2], { dynamicsDb: 13 })), 1, "no measurement is no verdict");
  assert.equal(
    chosen(candidate(1, 1, [1, 2], { dynamicsDb: 8 }), candidate(1, 2, [1, 2], { dynamicsDb: 13, planQualityRank: 1 })), 1,
    "the quality the library asks for comes first",
  );
});

test("original discography: a missing song comes with as few songs as possible that are there already", () => {
  const compilation = { secondaryTypeRank: 3 };
  const album = candidate(1, 101, [1, 2, 3, 4, 5, 6, 7, 8]);
  const box = candidate(2, 201, [1, 2, 3, 4, 5, 6, 7, 8, 20, 21], compilation);
  const small = [candidate(3, 301, [1, 20], compilation), candidate(4, 401, [2, 21], compilation)];
  const others = Array.from({ length: 20 }, (_, i) => candidate(10 + i, 1000 + i, [100 + i], compilation));

  for (const rest of [[], others]) {
    const chosen = (policy: "original_discography" | "fewest_albums") =>
      curateLibraryReleases([album, box, ...small, ...rest], true, policy).selectedEditionIds.filter((id) => id < 1000);
    assert.deepEqual(chosen("original_discography"), [101, 301, 401]);
    assert.deepEqual(chosen("fewest_albums"), [201]);
  }
});

test("a second edition of an album goes when its extra songs are on a compilation that stays anyway", () => {
  const album = candidate(1, 101, [1, 2, 3]);
  const expanded = candidate(1, 102, [1, 2, 4]);
  const rarities = candidate(2, 201, [4, 5], { secondaryTypeRank: 3 });
  const result = curateLibraryReleases([album, expanded, rarities], true);
  assert.deepEqual(result.selectedEditionIds, [101, 201]);
  assert.equal(result.representativeEditionIdByReleaseGroup.get(1), 101);
});

test("of two editions with the same wanted songs the one without unwanted ones is kept", () => {
  const plain = candidate(1, 101, [1, 2, 3]);
  const withConcert = candidate(1, 100, [1, 2, 3], { unwantedUnitCount: 12, planQualityRank: -1 });
  assert.deepEqual(curateLibraryReleases([withConcert, plain], true).selectedEditionIds, [101]);
});

test("a clean edition never gap-fills an explicit representative of the same release group", () => {
  const explicitAlbum = candidate(1, 101, [1, 2, 3, 4], {
    editionExplicitPreferenceRank: 2,
    planExplicitPreferenceRank: 1,
  });
  const unlabelledWithExplicitPlan = candidate(2, 201, [10, 11, 12], {
    editionExplicitPreferenceRank: 1,
    planExplicitPreferenceRank: 1,
  });
  const cleanSplitIntro = candidate(1, 102, [1, 2, 3, 5, 6], {
    editionExplicitPreferenceRank: 0,
    planExplicitPreferenceRank: 0,
  });
  const cleanOfUnlabelled = candidate(2, 202, [10, 11, 13], {
    editionExplicitPreferenceRank: 0,
    planExplicitPreferenceRank: 0,
  });
  const unlabelledDeluxe = candidate(1, 103, [1, 2, 3, 7], {
    editionExplicitPreferenceRank: 1,
    planExplicitPreferenceRank: 0,
  });
  const unlabelledSuperset = candidate(1, 104, [1, 2, 3, 4, 7], {
    editionExplicitPreferenceRank: 1,
    planExplicitPreferenceRank: 0,
  });
  const cleanSingle = candidate(3, 301, [20], {
    releaseTypeRank: 2,
    editionExplicitPreferenceRank: 0,
    planExplicitPreferenceRank: 0,
  });

  const explicitVsClean = curateLibraryReleases([explicitAlbum, cleanSplitIntro], true);
  assert.deepEqual(explicitVsClean.selectedEditionIds, [101]);

  const unlabelledPlanVsClean = curateLibraryReleases([unlabelledWithExplicitPlan, cleanOfUnlabelled], true);
  assert.deepEqual(unlabelledPlanVsClean.selectedEditionIds, [201]);

  const deluxeStillGapFills = curateLibraryReleases([explicitAlbum, cleanSplitIntro, unlabelledDeluxe, cleanSingle], true);
  assert.deepEqual(deluxeStillGapFills.selectedEditionIds, [101, 103, 301]);
  assert.ok(!deluxeStillGapFills.selectedEditionIds.includes(102));

  const supersetBlocksClean = curateLibraryReleases([explicitAlbum, cleanSplitIntro, unlabelledSuperset, cleanSingle], true);
  assert.deepEqual(supersetBlocksClean.selectedEditionIds, [104, 301]);

  const manualCleanSurvives = curateLibraryReleases(
    [explicitAlbum, { ...cleanSplitIntro, protected: true }],
    true,
  );
  assert.deepEqual(manualCleanSurvives.selectedEditionIds, [101, 102]);
});
