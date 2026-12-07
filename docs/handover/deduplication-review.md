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

---

## 9. Target rule vs. today

*Document-only direction from Robert and Product Owner follow-ups on #235. No
behaviour has been changed; Robert reviews before any code lands.*

### 9.1 Plain-words summary: why Japanese editions currently stay next to the regular album

Today, a Japanese edition does **not** stay next to the regular album simply
because it has bonus tracks — when the shared tracks resolve to the same
coverage units, curation *replaces* the regular edition with the Japanese
superset (case A). A Japanese edition stays *next to* the regular album when
the planner cannot prove the shared tracks are the same songs:

1. **Kana / non-Latin titles veto even a shared ISRC.**
   `coverage-identity.ts:normalizeText` strips everything outside `[a-z0-9#]`,
   so a kana title becomes `""`. `factsCompatible` then rejects
   `titlesMatch("", "skinny")` as `title_mismatch` — even when both recordings
   carry the exact same ISRC. The Japanese tracks become separate units, so
   curation monitors both editions as if they were two different albums (cases
   B, F, H).
2. **MusicBrainz orphan recordings on regional pressings.** Regional Japanese
   releases frequently link to separate recording MBIDs instead of the main
   release's recordings (seen in the `provider-release-ingestion-service.test.ts`
   fixture). Combined with kana titles or missing ISRCs, nothing merges them.
3. **Partial provider plans (> 50 % viability).** Because
   `AcquisitionPlanningService.evaluate` accepts any edition with `> 50 %`
   coverage, a Japanese edition that only matches a few tracks + its bonus
   track enters the candidate pool. Its unmatched shared tracks stay uncovered,
   so the regular edition is kept alongside it (case D).
4. **Curation off or manual pick.** With `enable_redundancy_filter` off
   (`selectPlainLidarrEditions`), any edition already monitored stays
   monitored; with a manual pick on the regular edition (case E), curation
   keeps the manual edition and adds the Japanese edition for the bonus track.

### 9.2 Precise target rule

Backed by Aurral's library model and Apple Music's presentation:

- **One MusicBrainz release group = one album** (smallest acquisition unit;
  never monitor half an album unless unavoidable).
- **True superset**: edition $A$ is a true superset of edition $B$ iff every
  canonical recording (coverage unit) in $B$ is also in $A$, **and** $A$ is
  obtainable as a complete (or at least as complete as $B$) single-edition
  acquisition plan. Title similarity alone never makes a superset; recording
  identity (MB recording MBID, MB redirect, or verified ISRC + compatible
  duration/version) decides.
- **Different mix / master**: a release carries a different performance or mix
  when MusicBrainz models it as a distinct recording (live vs studio, acoustic,
  remix, radio edit, mono vs stereo mix, or a remaster with a genuinely
  different runtime/recording MBID). Standard loudness/EQ remasters that
  MusicBrainz merges onto the same recording MBID are the **same** recording.
- **Selection rule**: keep the single most complete official edition that is a
  true superset of the others (deluxe / Japanese bonus tracks included). Keep a
  second edition of the same release group **only** when neither edition is a
  superset of the other (unique recordings or a different mix/master) and the
  cost model (§10) confirms a second edition beats covering the gap via a
  single or EP.

### 9.3 Cases A–K mapped: today vs. target rule

| Case | Scenario (10 shared tracks = units 1–10) | Today (curation on) | Target rule | Differs? |
|---|---|---|---|---|
| A | Same RG, JP = units 1–11 (complete superset) | JP only, regular pruned | **JP only** (true superset) | No |
| B | Same RG, JP = distinct units 21–31 (kana / orphan MBIDs, same ISRCs) | regular + JP | **JP only** once ISRC+duration merges non-Latin titles | **Yes** |
| C | Separate RG, JP = units 1–11 | JP RG only | **JP RG only** (cross-RG set cover) | No |
| D | Same RG, JP partial plan (attainable = 1, 2, 3, 11) | regular + JP | **regular only** if JP fails completeness threshold; bonus 11 goes to wanted or gap-fill if obtainable as a single | **Yes** |
| E | Regular is a manual pick, JP = 1–11 | regular + JP | **regular (manual) + single/EP** if bonus 11 exists elsewhere; JP only if 11 is exclusive and user allows gap-fill | **Partially** |
| F | Same RG, JP same 10 songs as distinct units 21–30 (kana + orphan MBIDs) | regular + JP (full duplicate) | **regular only** (identical units after ISRC+duration merge; Latin/official tie-break wins) | **Yes** |
| G | Same as A, curation **off** | regular only (`albumTitleMatch`) | **regular only** (Lidarr-like: 1 edition per RG) | No |
| H | Separate RG, distinct units (kana / orphan MBIDs, same ISRCs) | both RGs | **single RG** once coverage identity merges units | **Yes** |
| J | Same as A, JP title is Latin, curation **off** | JP only (more units wins) | **JP only** (most complete single edition for the RG) | No |
| K | Regular complete (10/10), JP 1–11 missing 12th bonus (11/12) | JP only (blind to completeness) | **regular only** (complete edition beats incomplete superset; missing 12th track stays wanted) | **Yes** |

### 9.4 Minimal change list (ordered by risk) and production-clone dry-run

1. **Low risk — Fix non-Latin title veto in `coverage-identity.ts` (P3):**
   In `factsCompatible`, when either normalised base title is empty (non-Latin
   script), do not emit `title_mismatch` on an `isrc` edge (keep duration and
   version vetoes), and stop treating two empty titles as a match. Also check
   `observedLengthsMs` when stamped `length_ms` is null.
   *Code:* `api/src/services/music/coverage-identity.ts`, `coverage-identity.test.ts`.
2. **Low risk — Surface merge rejections & orphan-recording diagnostics (P5):**
   Persist or expose `CoverageUnitResolution.rejections` per supplemental
   edition so operators can distinguish genuine bonus tracks from MB orphan
   recordings before any unmonitor runs.
   *Code:* `library-curation-service.ts`, `library-user-decisions.ts`.
3. **Medium risk — Completeness input for curation (P1):**
   Expose target track count and best single-plan coverage on
   `EvaluatedEditionPlanSummary` and `CurationEditionCandidate`. Rank complete
   editions ahead of incomplete ones in `comparePrimaryEditionCandidates` and
   block `pruneRedundantEditions` from dropping a complete edition in favour of
   an incomplete one.
   *Code:* `acquisition-planning-service.ts`, `library-curation-service.ts`,
   `library-curation-planner.ts`.
4. **Medium risk — Single-plan attainability (P2):**
   Compute `attainableRecordingIds` from the best plan (or per-provider max)
   rather than the union of all ranked plans in
   `AcquisitionPlanningService.evaluate`.
   *Code:* `acquisition-planning-service.ts`, `library-curation-service.ts`.
5. **High risk (3.0) — Replace greedy/prune heuristic with cost-based set cover (§10).**

**Mandatory dry-run procedure before deploying any curation change** (because
unmonitoring with *Remove unmonitored files* enabled deletes files):

1. Copy the production SQLite DB to an isolated clone (never touch the live DB
   while the container runs).
2. Snapshot current `LibraryAlbums`, `LibraryEditions`, and `TrackFiles` counts
   per artist (`SELECT library_id, COUNT(*) FROM LibraryEditions GROUP BY 1`).
3. Run `LibraryCurationService.curateLibrary` on the clone with file deletion
   disabled, and diff `LibraryEditions` before vs. after.
4. Feed the removed `edition_id` set through
   `classifyUnmonitoredFileDeletes` (`unmonitored-file-policy.ts`) in read-only
   mode and list every file that would be deleted and which surviving monitored
   edition covers its recording.
5. Spot-check Japanese/deluxe albums (including Bastille and Bakermat) to verify
   zero unintended recording losses before rolling out.

---

## 10. Target model: hierarchical, availability-aware, cost-based set cover

### 10.1 Modes: Dedup OFF vs. Dedup ON

- **Dedup OFF (`enable_redundancy_filter = false`)**: Lidarr-like. Every
  MusicBrainz release group matching the metadata profile is monitored, with
  **exactly one** edition per release group (complete official edition
  preferred). No cross-release-group pruning.
- **Dedup ON (`enable_redundancy_filter = true`)**: Hierarchical, weighted set
  cover per artist across the artist's whole discography. Albums (editions)
  remain the smallest acquisition unit — never half albums. The "most complete
  superset edition" rule (§9.2) is a direct special case of this model.

### 10.2 Formal ILP formulation

**Sets (per artist, per audio library):**

- $R$: canonical MusicBrainz recording IDs across the artist's in-scope
  discography (after MB redirect collapse and ISRC/MB mapping of provider
  tracks).
- $R_{\text{coverable}} \subseteq R$: recordings obtainable from at least one
  connected provider at the library's configured quality profile (§10.4).
- $E$: candidate editions (MusicBrainz releases) that pass the catalogue filter
  and obtainability threshold, each covering $S_e \subseteq R_{\text{coverable}}$.
- $G$: release groups partitioning $E$ (albums, EPs, and singles are all
  release groups).

**Decision variables:**

- $x_e \in \{0, 1\}$: monitor edition $e$.
- $y_g \in \{0, 1\}$: at least one edition of release group $g$ is monitored.

**Objective:**

$$
\min \;\;
\beta \sum_{g \in G} \Big(\sum_{e \in g} x_e - y_g\Big)
\;+\; \lambda \sum_{r \in R_{\text{coverable}}} \Big(\sum_{e \ni r} x_e - 1\Big)
\;+\; \alpha \sum_{g \in G} y_g
\;+\; \sum_{e \in E} c_e x_e
$$

**Constraints:**

$$
\sum_{e \ni r} x_e \ge 1 \quad \forall r \in R_{\text{coverable}}
$$
$$
x_e \le y_g \quad \forall e \in g, \qquad
y_g \le \sum_{e \in g} x_e \quad \forall g \in G, \qquad
x_e, y_g \in \{0, 1\}
$$

*(User-pinned/manual editions add $x_e = 1$; user-excluded editions/groups
add $x_e = 0$ and remove their exclusive recordings from $R_{\text{coverable}}$.)*

**Meaning of terms and default weight order:**

1. **Hard constraint — Coverage of $R_{\text{coverable}}$:** every obtainable
   recording is covered at least once. Unobtainable recordings ($R \setminus
   R_{\text{coverable}}$) are excluded from the constraint and placed on a
   **wanted** list so they never force monitoring of unobtainable albums.
2. **$\beta$ (extra editions of the same release group):** Robert's primary
   dislike — a duplicate album is immediately visible in Plex/Jellyfin, whereas
   a duplicate track across an album and a single is much less visible.
3. **$\lambda$ (duplicate recordings):** linear in $x_e$ because
   $\sum_{r} (\sum_{e \ni r} x_e - 1) = \sum_e x_e |S_e| - |R_{\text{coverable}}|$.
   Penalises carrying the same recording twice across chosen editions.
4. **$\alpha$ (number of release groups monitored):** prefers fewer release
   groups once extra editions and duplicate recordings are minimised.
5. **$c_e$ (optional per-release preference cost):** small tie-breaker encoding
   release-type and edition quality preference:
   - official original album / EP: very low cost;
   - single: very low cost (slightly above album/EP when covering the same
     tracks, so an album beats ten singles);
   - compilation / greatest hits: higher cost (avoid unless it covers unique
     recordings);
   - official / Latin-script / preferred-country / digital / earlier date: tiny
     negative tie-break.

**Configurable weights with sensible defaults:**
Setting $\beta \gg \lambda \gg \alpha \gg \max |c_e|$ (for example,
$\beta = 10{,}000$, $\lambda = 100$, $\alpha = 10$, $c_e \in [0, 5]$) produces
a clean lexicographic priority:
**coverage (hard) $\to$ no second edition of the same album ($\beta$) $\to$
fewest duplicate recordings ($\lambda$) $\to$ fewest release groups ($\alpha$)
$\to$ official/original preference ($c_e$)**. All four weights should be
configurable in the library's metadata/curation profile.

### 10.3 Solving

- **Typical artist (exact):** Most artists have 5–80 candidate editions and
  20–400 recordings. A small branch-and-bound solver (pure TypeScript, zero
  native dependency) or an embedded WASM/JS ILP solver (e.g. HiGHS via
  `highs` or `glpk.js`) solves these instances to proven optimality in a few
  milliseconds.
- **Huge discographies (fallback):** When an artist exceeds a configurable
  branch/time budget (e.g. classical/compilation-heavy artists with > 200
  editions), fall back to a deterministic greedy pass minimising marginal cost
  per newly covered recording (incorporating $\beta$, $\lambda$, $\alpha$, and
  $c_e$), followed by a reverse-prune pass.
- **Incremental apply:** Recompute on artist refresh and **diff** the resulting
  monitored set against `LibraryEditions` so unchanged editions are not churned.

### 10.4 Availability-aware coverage ($R_{\text{coverable}}$)

**How today's code decides availability — and where it doesn't:**

- `LibraryCurationService.curateLibrary` loads `require_provider_availability`
  (default on) from `MetadataProfiles` and drops editions with no viable plan.
- Viability is decided by `AcquisitionPlanningService.evaluate`: any plan
  covering `> 50%` of the edition's tracks (`plan.coverage * 2 >
  orderedTrackIds.length`) makes the edition viable.
- `attainableRecordingIds` is the **union** across all ranked plans (across all
  providers), even though execution is strictly mono-provider.
- **Gap:** There is no artist-wide $R_{\text{coverable}}$ set or separate
  wanted-recording list. If an edition has 6 of 11 tracks on a provider, it
  enters curation as "available" and gets monitored while 5 tracks can never be
  downloaded; conversely, if a whole album is unobtainable, `require_provider_availability`
  drops it from curation entirely rather than tracking its missing recordings
  as wanted.

**Target policy:**

- Compute $R_{\text{coverable}}$ as the set of recordings with at least one
  available provider track at the library's configured quality profile.
- Admit an edition $e \in E$ as a set-cover candidate only if it is complete
  (or above a strict configurable obtainability threshold, e.g. 100 % by
  default, falling back to partial only when no complete edition exists for a
  coverable recording).
- Recordings in $R \setminus R_{\text{coverable}}$ are persisted as **wanted
  recordings** (surfaced on the Wanted page and re-checked when provider
  catalogues refresh) and never force monitoring of unobtainable editions.

### 10.5 Provider mixing in acquisition plans (target policy)

**Today:** Every acquisition plan in `acquisition-plan-optimizer.ts` is
strictly **mono-provider** (a composite may combine multiple editions from the
*same* provider, e.g. an album + a single on TIDAL, never TIDAL + Deezer). A
per-track fallback during download stays on the command provider; a whole-album
fallback switches the entire edition to another provider.

**Target policy:**

1. **One provider per edition by default:** preserves consistent master, tags,
   artwork, loudness, and gapless playback.
2. **Controlled cross-provider per-track gap fill:** allowed **only** when the
   edition's primary provider is missing specific tracks *and* another
   connected provider offers a track that is **provably the same recording**
   (matching ISRC or accepted MusicBrainz recording MBID + compatible duration,
   within the quality profile).
3. **No free per-track "best provider anywhere":** mixing TIDAL, Apple Music,
   and Deezer track-by-track across a complete album mixes masters and breaks
   album cohesion.
4. **Interaction with set cover:** Suppose an album is complete on Deezer
   except for track 7, and track 7 exists on a YouTube Music single with the
   same ISRC / MB recording ID.
   - Under strict mono-provider planning, the Deezer album is incomplete (9/10)
     and curation must either monitor a second edition or add the YouTube
     single as a separate release group ($\alpha$ + potential $\lambda$
     penalty).
   - Under controlled gap-fill, track 7 is provably coverable inside the Deezer
     edition's acquisition plan (flagged `is_gap_fill = 1` on the imported
     `TrackFiles` row; see `docs/handover/known-issues-and-3.0.md` §7), so the
     edition counts as 10/10 obtainable in $R_{\text{coverable}}$ without
     monitoring an extra single release group in Plex.

### 10.6 Track identity and reference-project comparison (`.ref_*`)

Discogenius should reuse MusicBrainz recording semantics rather than inventing
a parallel identity system:

- **Live vs. studio:** distinct MB recordings $\to$ distinct elements in $R$.
- **Remasters:** usually the same MB recording per MusicBrainz style guidelines
  $\to$ same element in $R$ (merged via recording MBID / redirect).
- **Provider mapping:** map provider tracks (TIDAL, Apple, Deezer, YTM, etc.)
  to MB recordings via ISRC first, then MB release/track lookups. The
  historical failure mode was treating unlinked provider tracks as separate
  unmerged items instead of collapsing them onto one canonical recording.

How the local reference projects handle recording identity and editions:

| Project (`.ref_*`) | Recording identity | Edition / release selection |
|---|---|---|
| **MusicBrainz Picard** (`.ref_picard/picard/album.py`, `mbjson.py`, `formats/`) | Canonical `musicbrainz_recordingid` (ID3 UFID / MP4 `MusicBrainz Track Id` / Vorbis `MUSICBRAINZ_TRACKID`). Distinguishes recording from release track. | User/matcher binds files to one specific MB release (`musicbrainz_albumid`) within a release group (`musicbrainz_releasegroupid`). |
| **Lidarr** (`.ref_lidarr/src/NzbDrone.Core/Music/Services/ReleaseService.cs`) | `ForeignRecordingId` (MB recording MBID) on every track; `GetReleasesByRecordingIds` maps recordings back to candidate releases. | Strictly **one** monitored `AlbumRelease` per `Album` (release group). `SetMonitored` unmonitors all sibling releases in the group. No cross-album deduplication. |
| **Aurral** (`.ref_aurral/docs/src/content/docs/development/track-matching.mdx`) | Recording MBID taken strictly from MB release data; merged MB recording IDs count as the same recording. Exact-title matches allow 10 s length tolerance; partial titles 2 s. Non-Latin title mismatches are rejected unless matched by exact release listing. | One library album = one MB release group (`release_group_mbid`), pinned to a single `requestedRelease` (`releaseResolver.ts`). |
| **Jellyfin** (`.ref_jellyfin/MediaBrowser.Controller/Entities/Audio/MusicAlbum.cs`, `MusicBrainzRecordingId.cs`) | `MetadataProvider.MusicBrainzRecording` read from embedded `MUSICBRAINZ_TRACKID` tags. | `MusicAlbum` keys on `MetadataProvider.MusicBrainzReleaseGroup` (with release MBID as secondary); duplicate editions in the same folder tree appear as duplicate albums in the UI. |
| **Kodi** (`.ref_kodi/xbmc/music/Song.cpp`, `Album.cpp`, `TagLoaderTagLib.cpp`) | `CSong.strMusicBrainzTrackID` (= MB recording MBID, loaded from UFID / Vorbis tag). | `CAlbum` stores both `strReleaseGroupMBID` and `strMusicBrainzAlbumID`; tracks match by `(strMusicBrainzTrackID, iTrack)`. |

### 10.7 Worked examples

Assume default weights $\beta = 10{,}000$, $\lambda = 100$, $\alpha = 10$,
$c_{\text{album}} = 1$, $c_{\text{single}} = 2$.

1. **Deluxe vs. Standard + Single:**
   - Standard edition (RG 1): recordings $\{1..10, 11\}$ (11 tracks).
   - Deluxe edition (RG 1): recordings $\{1..10, 12..21\}$ (20 tracks; lacks track 11).
   - Single (RG 2): recording $\{11\}$ (1 track).
   - *Option A (Deluxe + Standard):* 2 editions in RG 1 $\to$ $1\beta + 10\lambda + 1\alpha + 2 = 11{,}012$.
   - *Option B (Deluxe + Single):* 1 edition in RG 1, 1 in RG 2, 0 duplicates $\to$ $0\beta + 0\lambda + 2\alpha + 3 = 23$.
   - **Winner:** Deluxe + Single (23 vs. 11,012). No duplicate album in Plex, zero duplicate tracks.
   - *Contrast:* If covering the missing tracks required 12 singles that each overlapped heavily with other albums, or if track 11 existed nowhere else, Deluxe + Standard is the only feasible (or lower-cost) cover and is chosen automatically.

2. **Japanese edition with 1 bonus track:**
   - Regular edition (RG 1): recordings $\{1..10\}$.
   - Japanese edition (RG 1): recordings $\{1..10, 11\}$ (all 11 obtainable; shared tracks merged via MB recording ID or ISRC+duration).
   - *Option A (JP only):* $0\beta + 0\lambda + 1\alpha + 1 = 11$.
   - *Option B (Regular + JP):* $1\beta + 10\lambda + 1\alpha + 2 = 11{,}012$.
   - **Winner:** JP only (11) when complete. If JP is only partially obtainable (say 4/11), JP is excluded from $E$; Regular (10/10) is chosen and bonus track 11 goes to the wanted list.

3. **Live album alongside studio album:**
   - Studio album (RG 1): studio recordings $\{1..10\}$.
   - Live album (RG 2): live recordings $\{101..110\}$ (distinct MB recordings).
   - Both RGs are required to cover $R_{\text{coverable}} = \{1..10, 101..110\}$: $0\beta + 0\lambda + 2\alpha + 2 = 22$.
   - **Winner:** Both Studio and Live are monitored cleanly with zero duplicate penalty.

4. **Deezer album missing 1 track + YouTube single (gap-fill interaction):**
   - Album (RG 1) has recordings $\{1..10\}$. Deezer has $\{1..9\}$; YouTube single (RG 2) has $\{10\}$ with matching ISRC/MB recording.
   - *With controlled per-track gap-fill:* RG 1's plan uses Deezer for 1–9 + YouTube gap-fill for 10, so RG 1 is 10/10 obtainable. Set cover picks RG 1 only ($0\beta + 0\lambda + 1\alpha + 1 = 11$), and track 10 records `source_provider = 'youtube-music'`, `is_gap_fill = 1`.
   - *Without cross-provider gap-fill:* RG 1 (Deezer, 9/10) + RG 2 (YouTube single, 1/1) costs $2\alpha + 3 = 23$ and creates a separate single in the library.

### 10.8 Edge cases

- **Remaster vs. original:** When MusicBrainz maps both to the same recording
  MBID, they collapse to one element in $R$ and only the preferred/more
  complete edition is kept. When a remaster has a distinct MB recording MBID
  (e.g. a genuinely different remix or extended edit), it stays a separate
  element in $R$.
- **Unmapped tracks without MBID or ISRC:** If a local file or provider track
  lacks both a recording MBID and an ISRC, fall back to normalised
  title + duration + version qualifiers (`coverage-identity.ts`), but never
  merge non-Latin titles across scripts without an ISRC or MB release link.
- **Japanese bonus tracks:** Handled identically to deluxe bonus tracks once
  shared recordings resolve to the same unit (§9.1, §10.7 #2).
- **Live albums:** Distinct MB recordings by MusicBrainz definition, so they
  never collide with studio albums (§10.7 #3).

### 10.9 Mapping onto current curation code and migration plan

**What to remove (subtract before add):**
- The 3-stage heuristic inside `library-curation-planner.ts`
  (`selectRepresentativeEdition` $\to$ `selectSupplementalCover` $\to$
  `pruneRedundantEditions`), where `pruneRedundantEditions` can silently
  overturn `albumTitleMatch` and ignores edition completeness.
- Union-of-plans `attainableRecordingIds` in
  `acquisition-planning-service.ts:evaluate`.
- The `> 50%` viability hack for curation candidacy (replace with strict
  obtainability + wanted-recordings output).

**What to keep / adapt:**
- Keep `coverage-identity.ts` (with P3 non-Latin ISRC fix) as the recording
  equivalence layer.
- Keep `LibraryUserExclusions`, manual edition pins (`selection_mode = 'manual'`),
  and `LibraryAlbums.locked` as hard constraints ($x_e = 1$ / $x_e = 0$) fed
  into the solver.
- Keep `library-curation-repository.ts:replaceAutomaticCuration` and
  `classifyUnmonitoredFileDeletes` (with diff-only persistence).
- Implement the solver as a **pure, side-effect-free module** (e.g.
  `artist-set-cover-solver.ts`) with exhaustive golden tests covering all
  worked examples and cases A–K.

**Migration plan (phased, safe on existing libraries):**
1. **Phase 1 (non-breaking):** Land P3 (non-Latin ISRC fix), P5 (explain
   supplementals), and the pure set-cover solver behind a dry-run / shadow
   comparison command (`CurateArtist --dry-run` or diagnostic endpoint) that
   logs the diff between current `curateLibraryReleases` and the ILP solver on
   real libraries without mutating `LibraryEditions`.
2. **Phase 2 (opt-in):** Add configurable weights ($\beta, \lambda, \alpha$)
   and a `wanted_recordings` projection; allow opting a library into the new
   solver after reviewing the dry-run diff on a production clone (§9.4).
3. **Phase 3 (cutover in 3.0):** Make the cost-based solver the sole automatic
   curation engine, delete the old 3-stage heuristic, and add controlled
   cross-provider gap-fill with per-track provenance.
