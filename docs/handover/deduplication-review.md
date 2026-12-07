# Discography deduplication review (issue #235, PR 4)

Status: review only, no behaviour changed. Read from `main` at `735a9d9d`
(release 2.30.3). Not live-verified: no running container, no provider tokens,
no Bastille or Bakermat library was available. Planner claims below were checked
by running the real `curateLibraryReleases` on synthetic candidates (see
"How this was verified").

## 1. Where deduplication happens

Deduplication is not a single step. It is spread over four layers, and each
layer drops or merges something different:

| Layer | Question it answers | Code |
|---|---|---|
| Catalogue filter | Is this release group or edition in scope at all? | `api/src/services/metadata/musicbrainz-release-group-filter.ts:getMusicBrainzReleaseGroupIncludeDecision`, `isReleaseStatusIncluded` |
| Provider matching | Which provider tracks can source which edition tracks? | `api/src/services/providers/provider-release-ingestion-service.ts:ProviderReleaseIngestionService.ingest`, `api/src/services/music/provider-release-relation.ts:determineProviderReleaseRelation` |
| Coverage identity | Are two MusicBrainz recordings the same performance? | `api/src/services/music/coverage-identity.ts:resolveCoverageUnits`, loaded by `api/src/services/music/coverage-identity-repository.ts:loadCoverageUnitsForRecordings` |
| Edition set cover | Which editions does this library monitor? | `api/src/services/music/library-curation-planner.ts:curateLibraryReleases` (on) / `selectPlainLidarrEditions` (off), driven by `api/src/services/music/library-curation-service.ts:LibraryCurationService.curateLibrary` |

Persistence is `api/src/services/music/library-curation-repository.ts:replaceAutomaticCuration`.
File deletion after an unmonitor is `api/src/services/mediafiles/unmonitored-file-policy.ts:classifyUnmonitoredFileDeletes`.
Per-edition provider source cover (which provider albums fill one edition) is a
separate set cover in `api/src/services/music/acquisition-plan-optimizer.ts`; it
does not decide which editions are monitored.

## 2. Flow during artist refresh and curation

```mermaid
flowchart TD
  A[RefreshArtist<br/>ArtistPipelineService.executePipeline] --> B[MB sync: Albums = release groups,<br/>AlbumEditions = releases, Tracks, Recordings]
  B --> C[MatchArtistProviders<br/>RefreshArtistService.matchArtistProviders]
  C --> C1{provider UPC equals<br/>an AlbumEditions.barcode?}
  C1 -- yes --> C2[match only those editions<br/>ISRC hits locked to identity targets]
  C1 -- no --> C3[soft path: primary edition plus<br/>fan-out to same-RG siblings by title/duration]
  C2 --> D[ProviderEditionMatches relation:<br/>exact / source_superset / source_subset / overlap<br/>ProviderTrackMatches]
  C3 --> D
  D --> E[ARTIST_REFRESH_COMPLETE -> RescanFolders<br/>-> ARTIST_SCANNED -> CurateArtist]
  E --> F[CurationService.processAll<br/>per audio library, scoped to LibraryArtists]
  F --> G[selectCandidateEditions:<br/>type + secondary-type filter per release group]
  G --> H[evaluateCandidatePlansAsync:<br/>read-only plans, viable if coverage > 50%,<br/>attainable recordings = union of all ranked plans]
  H --> I[filters: status, availability,<br/>LibraryUserExclusions, manual protection]
  I --> J[loadCoverageUnitsForRecordings:<br/>recordings -> coverage units<br/>ISRC edges, then title+duration edges, with vetoes]
  J --> K{enable_redundancy_filter}
  K -- off --> L[selectPlainLidarrEditions:<br/>keep every monitored edition,<br/>else one representative per RG]
  K -- on --> M[curateLibraryReleases]
  M --> M1[1. representative per anchored RG<br/>selectRepresentativeEdition]
  M1 --> M2[2. gap-fill novel units<br/>exact cover if pool <= 20, else greedy;<br/>originals before compilations]
  M2 --> M3[3. pruneRedundantEditions:<br/>drop any unprotected edition whose units<br/>others already cover at equal or better type]
  M3 --> N[replaceAutomaticCuration<br/>LibraryAlbums / LibraryEditions / scopes]
  L --> N
  N --> O[syncCurationOutcomes: replaced-by text<br/>discardUnselectedPlans, replan selected]
  O --> P[DownloadMissing reads full plans of<br/>every monitored edition]
```

Event wiring: `api/src/services/commands/handlers/refresh-handlers.ts:handleMatchArtistProviders`
emits `ARTIST_REFRESH_COMPLETE`; `api/src/services/music/curation.listener.ts:initCurationListeners`
chains `RescanFolders` and then `CurateArtist`; `api/src/services/commands/handlers/curation-handlers.ts:handleCurateArtist`
and `handleApplyCuration` call `api/src/services/music/curation-service.ts:CurationService.processAll`.
Refresh itself does not unmonitor anything. All monitor decisions happen in the
curation pass.

### 2.1 Catalogue filter

- Release-group type filter runs per edition row in
  `LibraryCurationService.selectCandidateEditions` via
  `getMusicBrainzReleaseGroupIncludeDecision`. A release group with no
  secondary types passes; with secondary types, one enabled type is enough.
- Status is checked later in `curateLibrary` with `isReleaseStatusIncluded`.
  Default config (`api/src/services/config/config.ts`) includes only
  `official`; a missing status is excluded (`unclassified_release_status`).
  Pseudo-releases (where MusicBrainz keeps transliterated or translated
  tracklists) are excluded by default.
- `require_provider_availability` (default on) drops every edition without a
  viable plan before set cover runs.

### 2.2 Provider matching

- UPC identity is exclusive: a provider album whose UPC equals an edition
  barcode only matches those editions
  (`ProviderReleaseIngestionService.ingest`, test
  `provider-release-ingestion-service.test.ts` "UPC identity blocks soft
  fan-out to region orphans", which uses a "Frank Japan" edition).
- Without a UPC hit the soft path fans out to sibling editions of the same
  release group by title and duration. This is how a Japanese edition usually
  gets accepted matches: the regular provider album is matched onto it as
  `source_subset` (it lacks the bonus tracks).
- The track matcher refuses a near title with a large runtime gap
  (`provider-track-matcher.test.ts` "a title-similar track with a grossly
  different runtime is not a match", again from the Japanese Frank release).

### 2.3 Coverage identity (the dedup key)

`resolveCoverageUnits` turns recordings into coverage units. One recording is
one unit unless evidence merges it. Evidence, strongest first:

1. `recording_identity` from `aliasRecordingIds`. The repository never fills
   this field, so the edge never fires in production. Recording redirects are
   instead collapsed at refresh by
   `api/src/services/catalog/catalog-recording-reconciliation.ts:reconcileRecordingRedirects`.
2. `isrc`: shared ISRC. ISRCs come from `Recordings.isrcs` (local-MB mode) and
   from provider ISRCs of accepted `ProviderTrackMatches`, so the online catalogue
   still gets ISRC edges when a provider supplies them.
3. `title_duration`: same normalised base title and same performance
   qualifiers, length within 2 s or 2 % (`durationsCompatible`).

Every non-identity edge goes through `factsCompatible`, which vetoes a merge on
`title_mismatch`, `version_mismatch` or `duration_mismatch`, checked against
every member of both components (no blind transitive closure). Rejections are
returned but `curateLibrary` discards them; only quarantined provider links are
logged.

### 2.4 Edition set cover (automatic curation on)

`curateLibraryReleases(candidates, true, compilationPolicy, suppressedUnitIds)`:

1. Candidates with no attainable units are dropped unless protected.
2. Anchoring: with `original_discography` (default) every non-compilation
   release group gets a representative; with `fewest_albums` only protected
   groups do.
3. Representative: `selectRepresentativeEdition` collapses unit-equal peers and
   sorts with `comparePrimaryEditionCandidates`: secondary type, has a usable
   plan, `albumTitleMatch`, **more attainable units**, status, explicit
   preference, medium (digital first), preferred country (US, GB, XW), fewer
   media, earlier date, id.
4. Gap-fill: units not covered by representatives or protected editions,
   minus units a user excluded, are covered with `selectSupplementalCover`
   (exact minimum cover for 20 or fewer candidates, else
   `deterministicGreedyCover`). Original-discography fills from non-compilations
   first, compilations second.
5. Prune: `pruneRedundantEditions` repeatedly removes the worst unprotected
   edition whose units are all covered by others of equal or better
   type/secondary rank. Non-representatives are tried first. This prune works
   across release groups, so a single fully contained in an album is dropped.
6. Surviving groups get a representative again (the old one if it survived).

`LibraryCurationService.curateLibrary` runs this once per `LibraryArtist` and
reconciles representatives across artists. File-owning editions whose
automatic matches predate `PROVIDER_TRACK_MATCHER_VERSION` are taken out of the
cover and put back as supplemental, so a stale match cannot unmonitor them.

### 2.5 Automatic curation off

`selectPlainLidarrEditions` keeps every edition the library already monitors
plus protected ones; only a group with nothing monitored gets one
representative. No gap-fill, no prune, no compilation drop. An edition that
lost provider availability stays when it is already monitored
(`keepMonitoredDespiteAvailability`).

### 2.6 Locks and user exclusions

- Manual edition pick: `LibraryEditions.selection_mode = 'manual'` makes the
  candidate `protected`. It is never pruned and is preferred as representative.
- Album lock (`LibraryAlbums.locked`, exposed as `monitored_lock` by
  `album-library-index-service.ts`) keeps the album row only. Automatic editions
  under a locked album are still replaced (`replaceAutomaticCuration` comment:
  "The album lock keeps the album row; it does not freeze automatic editions
  under it").
- User unmonitor writes `LibraryUserExclusions`
  (`api/src/services/music/library-user-decisions.ts:recordAlbumUserExclusion`,
  `recordEditionUserExclusion`). `curateLibrary` skips excluded groups and
  editions as candidates and passes `excludedRecordingIds` as
  `suppressedUnitIds`, so gap-fill does not chase those recordings elsewhere.
- Deletion: a curation unmonitor deletes a file only when the same recording
  has a file on a monitored edition (`classifyUnmonitoredFileDeletes`).

## 3. Principle check: albums are the smallest unit

Principle: monitor and download whole editions, no half albums unless
unavoidable, and aim for the most complete discography.

Where the code honours it:

- Selection is per edition. `contributedUnitIds` (the tracks an edition was
  kept for) is not persisted, and `DownloadMissing` downloads the full plan of
  every monitored edition. A supplemental edition kept for one bonus track is
  downloaded whole.
- A wanted release group with no offer stays wanted (CURATION_DEDUPLICATION
  "Type policy"), and gap-fill covers recordings that only a deluxe or
  compilation carries (planner test "original discography: a compilation is
  only a gap filler").
- An album is never pruned in favour of a single (planner test 11), and a
  compilation never pushes an original out under `original_discography`
  (`pruneRedundantEditions` priority check).

Where the code breaks it:

1. **Half-covered editions are eligible.** `AcquisitionPlanningService.evaluate`
   (`acquisition-planning-service.ts`) marks an edition viable when any plan
   covers more than half its tracks (`plan.coverage * 2 > orderedTrackIds.length`).
   A 6-of-11 edition is a normal candidate.
2. **Curation is blind to completeness.** `bestPlan.coverage` and
   `quality_tier` are loaded into `bestPlanByEdition` but never used;
   `CurationEditionCandidate` has no target track count. A complete regular
   edition and a superset edition missing one bonus track look the same except
   for unit count, and the superset wins (see case K below).
3. **Attainable units are a union across plans.** `evaluate` adds the tracks of
   every ranked plan to `attainableRecordingIds`. Plans are mono-provider, so an
   edition whose tracks 1-10 are on TIDAL and bonus 11 only on Deezer counts as
   11-of-11 attainable, though no single download delivers all eleven. Curation
   can then prune a complete edition for one that will stay partial.
4. **Short hybrid / YouTube imports** keep the tracks that landed and leave the
   rest wanted (documented in AGENTS.md). Intended, but it is a half album.

## 4. Why Japanese editions stay next to the regular album

Japanese editions are usually a release of the same MusicBrainz release group
with one or more bonus tracks. Whether curation keeps one, both, or the
Japanese one alone depends almost entirely on whether the shared tracks resolve
to the **same coverage units**.

### 4.1 Planner behaviour, measured

Ten shared tracks are units 1-10. "JP" is the Japanese edition.
`albumTitleMatch` false means a kana title. Output of the real
`curateLibraryReleases`:

| Case | Input | Curation | Result |
|---|---|---|---|
| A | same RG, JP = units 1-11 (shared recordings + bonus) | on | **JP only**, regular pruned |
| B | same RG, JP = distinct units 21-31 | on | regular + JP (JP gap-fill, contributes 11) |
| C | separate RG, JP = units 1-11 | on | JP RG only, regular RG dropped |
| D | same RG, JP attainable = 1, 2, 3, 11 | on | regular + JP (JP contributes 1) |
| E | regular is a manual pick, JP = 1-11 | on | regular + JP |
| F | same RG, JP same ten songs as distinct units 21-30 | on | regular + JP, full duplicate |
| G | as A | off | regular only (`albumTitleMatch` decides) |
| H | separate RG, distinct units | on | both RGs |
| J | as A but JP title is Latin | off | JP only (more units wins) |
| K | regular complete, JP 1-11 but missing a 12th bonus | on | JP only (no completeness input) |

So "Japanese edition next to the regular one" needs either distinct coverage
units (B, F, H), a partial JP plan (D), or protection (E). A clean superset
does not stay *next to* the regular edition; it *replaces* it (A, C), even
though `albumTitleMatch` was added so that a foreign-titled superset would not
become the representative (planner test "a same-titled edition beats a
foreign-titled superset"). That test runs with curation **off**; with curation
on, `pruneRedundantEditions` removes the regular representative because JP
covers all its units, and the JP edition is promoted.

### 4.2 Hypotheses checked against the code

| Hypothesis | Verdict | Evidence |
|---|---|---|
| Bonus tracks make the JP edition a superset | **Confirmed, but the effect is replacement, not co-existence** | Case A and C. With identical shared recordings the JP edition is kept and the regular one pruned. Gap-fill only keeps both when the regular edition carries units JP lacks (D). |
| Romanised / translated / kana titles block the merge | **Confirmed** | `coverage-identity.ts:normalizeText` keeps only `[a-z0-9#]`, so a kana title normalises to `""`. `resolveCoverageUnits` skips empty base titles for `title_duration`, and `factsCompatible` rejects `titlesMatch("", "skinny")` as `title_mismatch`, **which also vetoes a shared-ISRC edge**. A romanised ("Sukinī") or translated title fails `titlesMatch` the same way. Only shared recording MBIDs survive; that gives case F. |
| Different ISRCs | **Partly confirmed** | Different ISRCs only remove the `isrc` edge. Latin titles of equal length still merge by `title_duration`. Different ISRCs plus a non-Latin title leave no path at all. Same ISRC plus kana title is still vetoed (row above). |
| Different release groups | **Not a cause by itself** | Prune runs across release groups (case C, planner test 9). Separate groups only keep both when units differ (H). |
| Track-count tolerance | **Confirmed as a cause of partial JP plans** | The >50 % viability rule lets a JP edition with only some matched tracks in. Its unmatched shared tracks are not attainable, so the regular edition is not fully covered and both stay (D). |
| Duration tolerance | **Weak cause** | `durationsCompatible` allows 2 s or 2 %; both stamped and observed track lengths are tried (`anyDurationCompatible`). A JP remaster outside that window stays a separate unit. A recording with no stamped `length_ms` never enters the title bucket at all, even if `observedLengthsMs` exist. |
| MB pseudo-releases (transliterated tracklists) | **Rejected for default config** | `include_status_pseudo_release` defaults to false, so they are not candidates. |
| MB orphan recordings on JP releases | **Confirmed as real data shape** | Fixture "Deluxe and Japan use distinct recording MBIDs (MB orphans)" in `provider-release-ingestion-service.test.ts`. Combined with kana titles this is case F. |
| Stale matcher version keeps a JP edition with files | **Confirmed path** | `curateLibrary` re-adds file-owning editions with automatic matches older than `PROVIDER_TRACK_MATCHER_VERSION` as supplemental with no contributed units. |
| Curation off keeps both | **Confirmed** | `selectPlainLidarrEditions` keeps every monitored edition; once both are monitored, nothing unmonitors either. |

No test or fixture covers curation-on behaviour for a JP superset, a kana-titled
orphan recording set, or a partial JP plan. The Japanese fixtures that exist are
matching and ingestion tests (Frank, above), `library-files-rebind.test.ts`
(kana tracklist for "HIT ME HARD AND SOFT"), `lidarr-unmapped-fixture.test.ts`
(a JP SHM-CD) and `artwork-identity-regression.test.ts` ("Japanese Deluxe").

## 5. Docs that contradict the code

- `docs/MATCHING_SET_COVER_DESIGN.md` §0 cites
  `CurationService.findReleaseGroupsContainedByAlbums` with a largest-first
  sort. That function no longer exists; `curation-service.ts` only orchestrates.
- Same doc, status line: "per-edition set cover shipped in
  `acquisition-plan-optimizer.ts`" and "artist-wide coverage still open".
  Edition selection set cover lives in `library-curation-planner.ts`, and its
  prune already drops whole release groups per LibraryArtist. The
  release-group optimiser `artist-coverage-optimizer.ts:selectFewestReleaseGroupsForCoverage`
  and `findUnreachableManualEditionChoices` are only called from tests.
- Same doc §3 `canonicalScore` / first-appearance: not implemented. Release
  date is a late tie-break in `comparePrimaryEditionCandidates` only.
- `docs/CURATION_DEDUPLICATION.md` "Dedup": "Keys: recording MBID, then ISRC,
  then title/duration/position." Position is not used by coverage identity, and
  the recording-identity alias input is never populated.
- Same doc, "Online Servarr catalog often lacks ISRC/UPC": true for MB rows,
  but coverage identity also takes provider ISRCs from accepted track matches.
- Same doc "Automatic curation and user decisions": "Curation never overrides a
  user decision." For an album monitored by the user (`LibraryAlbums.locked = 1`)
  that holds for the album row only; its automatic editions are still replaced.
  The `locked_selection` path in `curateLibrary` is unreachable because
  `lockedEditionIds` is declared and never filled.

## 6. Dead or unreachable code found

Not removed here (docs-only PR). Each is a cleanup candidate:

- `library-curation-service.ts:curateLibrary`: `lockedEditionIds` is never
  populated, so `protectedReason = "locked_selection"` never happens there and
  the `locked` column read by `protectionRows` is unused.
- `library-curation-repository.ts:replaceAutomaticCuration`: options
  `reasonByReleaseGroupId` and `releasableFileEditionIds` have no production
  caller.
- `artist-coverage-optimizer.ts`: both exports are test-only.
- `coverage-identity.ts`: the `recording_identity` evidence kind has no
  production input.

## 7. Improvement proposals

Ordered by value for the Japanese-edition complaint and the album principle.
None is implemented. P1 to P3 change curation results on existing libraries;
with Remove unmonitored files on, that means file deletions, so each needs a
dry-run of the next pass on a production clone before deploy.

### P1. Give curation a completeness input

- Change: add the best single plan's coverage and the edition's track count to
  `CurationEditionCandidate`; rank complete before incomplete in
  `comparePrimaryEditionCandidates` (above unit count), and in
  `pruneRedundantEditions` never remove a complete edition when a covering
  edition is incomplete.
- Effect: case K keeps the complete regular edition; a JP superset only
  replaces it when the JP plan is also complete.
- Risk: medium. Representative changes on existing libraries; more editions
  stay monitored where both are partial.
- Code: `library-curation-planner.ts`, `library-curation-service.ts`
  (candidate build), `acquisition-planning-service.ts:evaluate` /
  `EvaluatedEditionPlanSummary` (expose target track count).

### P2. Attainable units from one plan, not the union

- Change: in `AcquisitionPlanningService.evaluate`, compute
  `attainableRecordingIds` from the best plan (or the per-provider maximum)
  instead of every ranked plan.
- Effect: curation only counts what one mono-provider download can deliver;
  ends the "covered on paper, partial on disk" case.
- Risk: medium. Fewer editions look complete, so more gap-fill editions get
  selected; the album availability page uses the same `evaluate` and must keep
  showing alternative plans.
- Code: `acquisition-planning-service.ts:evaluate`,
  `library-curation-service.ts:evaluateCandidatePlans*`.

### P3. Let strong evidence merge non-Latin titles

- Change: in `coverage-identity.ts:factsCompatible`, when one or both base
  titles normalise to empty (non-Latin script), treat the title as unknown
  rather than a mismatch for `isrc` edges only, keeping the duration and
  version vetoes. Fix the inverse at the same time: two empty base titles
  currently count as a title match.
- Effect: kana-titled orphan recordings that share an ISRC with the regular
  edition merge, so case F becomes case A (one edition kept) when a provider or
  local-MB supplies the ISRC.
- Risk: low to medium. A wrong provider ISRC could merge two songs; limit to
  ISRCs seen on both recordings and require the duration veto to pass.
  Online-catalogue installs without provider ISRCs gain nothing.
- Code: `coverage-identity.ts` (`factsCompatible`, `resolveCoverageUnits`),
  `coverage-identity.test.ts`.

### P4. Decide the superset rule explicitly (product decision)

- Today a pure-superset JP edition replaces the regular one with curation on
  (case A) and loses to it with curation off (case G). Pick one:
  (a) fewest editions: keep JP only (current on behaviour; the library folder
  and tags use the JP edition title); or
  (b) canonical name: keep the regular edition as representative and the JP
  edition only as supplemental, accepting duplicate files for shared tracks; or
  (c) keep the regular edition and drop bonus-only units unless a setting asks
  for them.
- Code: `library-curation-planner.ts:pruneRedundantEditions` (take
  `albumTitleMatch` / `preferredCountry` into the removal order) and a config
  key if (c).
- Risk: (b) doubles disk use for affected albums; (c) makes the discography
  less complete by design.

### P5. Explain why two editions are kept

- Change: keep `CoverageUnitResolution.rejections` for the curated scope and
  show, per supplemental edition, its contributed tracks and the merge that was
  refused (`title_mismatch`, `duration_mismatch`, …) on the album page.
  `LibraryCurationOutcomes` already carries "replaced by"; supplementals have no
  explanation.
- Effect: users and agents can tell a real bonus track from a failed merge
  without a database session.
- Risk: low. Read-side only; watch the cost of storing rejections for large
  scopes.
- Code: `library-curation-service.ts:curateLibrary`,
  `library-user-decisions.ts:albumDecisionView` / `editionDecisionLabel`,
  album route and UI.

### P6. Tests that pin the Japanese cases

- Add planner tests for cases A, D, F and K with curation on, and a
  `resolveCoverageUnits` test for a kana-titled recording sharing an ISRC with
  its Latin original. They document today's behaviour and must be updated
  deliberately by P1-P4.
- Risk: none. Code: `library-curation-planner.test.ts`,
  `coverage-identity.test.ts`.

### P7. Remove the dead paths in §6

- Effect: `locked_selection` stops looking like a live feature; fewer options
  on `replaceAutomaticCuration`.
- Risk: low; `tsc` catches callers. Do it before P1 so the candidate type is
  smaller.

### P8. Raise the viability threshold (product decision)

- Change: require a complete plan (or a configurable ratio) before an edition
  is a curation candidate, falling back to the best partial edition only when
  no edition of the release group is complete.
- Effect: fewer half albums; release groups that only exist partially on
  providers stay wanted.
- Risk: medium. Libraries that rely on partial plans lose monitored editions.
- Code: `acquisition-planning-service.ts:evaluate`, candidate filter in
  `library-curation-service.ts:curateLibrary`.

## 8. How this was verified

- Read: `library-curation-planner.ts` (all), `library-curation-service.ts`
  (`selectCandidateEditions`, `curateLibrary`, helpers),
  `coverage-identity.ts` and `coverage-identity-repository.ts` (all),
  `acquisition-planning-service.ts:evaluate`, `curation-service.ts`,
  `curation.listener.ts`, `curation-handlers.ts`, `refresh-handlers.ts`,
  `library-curation-repository.ts:replaceAutomaticCuration`,
  `library-user-decisions.ts`, `musicbrainz-release-group-filter.ts`,
  `provider-release-relation.ts`, the ingestion doc comment, and the tests
  named above.
- Ran a copy of `library-curation-planner.ts` (only the `normalizeTitle`
  import stubbed; `albumTitleMatch` was passed in directly) under
  `node --experimental-strip-types` for cases A-K in §4.1. The scratch script
  was outside the repository and is not committed.
- Not verified: live data, real MusicBrainz Japanese releases, provider
  responses, `yarn ci` (no code changed).
