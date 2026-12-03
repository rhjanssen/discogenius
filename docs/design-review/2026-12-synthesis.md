# Discogenius product-owner synthesis (2026-12)

Docs-only. Merges three inputs into one decision document and backlog:

1. Robert's architecture study (`discogenius-architecture-study.md`, 3 Dec 2026, v2.28.1; claims tagged gemeten/code/te controleren).
2. Gemini design review, PR #196 (`docs/design-review/2026-12-design-review.md`, 354 lines, run 47126069646).
3. Claude code review #197: **produced nothing.** The run hit the 5-hour limit after 6 minutes (run 47135535843); branch `agent/issue-197` is identical to `main`. The Gemini failover run 47136866745 has been `in_progress` since 15:18Z with no commits, and the workflow has no `timeout-minutes`. #197 stays open and is re-triggered below.

Vocabulary follows Lidarr: **refresh** = metadata, **scan** = disk. Rules in force: MusicBrainz is canonical identity, providers are availability only, pure Fluent UI v9, clean slate (no migrations or shims), subtract before you add, nothing here touches the live DB.

Verified by me against `main` @ `0111ca3` while writing this:
- `api/src/services/mediafiles/library-scan.ts:1328-1335`: for every already-tracked file, `DELETE FROM UnmappedFiles` runs inside `withSqliteWriteGate`. Confirms Gemini finding 6.
- `app/src/pages/dashboard/Dashboard.tsx:653` renders `<LibraryMaintenancePanel />`. Confirms both reviews on UX.
- `api/src/services/download/download-processor.ts:481`: `MAX_CONCURRENT_DOWNLOADS` is already env-configurable (`DISCOGENIUS_MAX_CONCURRENT_DOWNLOADS`, default 2). So "make it configurable" is half done; the work is a sane default, a per-provider limit and a settings/UI exposure.
- `SharedArrayBuffer` appears in 6 non-test files (`media-file-lock.ts`, `disk-admission.ts`, `artwork-materialize-followup.ts`, `provider-request-state.ts`, `database.ts`, `sqlite-write-mutex.ts`): the lock-fabric claim is real; its scale (about 1,500 LOC) I did not recount.
- `.github/workflows/agent-dispatch.yml` has no `timeout-minutes` (default 6 h per job).

Not independently verified: the per-artist `ArtistStatistics` x5 refresh, serial tag-write cost, and all Aurral/Lidarr/Picard/Jellyfin citations. They are taken from the two reviews and should be spot-checked by the #197 re-run.

## 1. Where the reviews agree (adopt as decided)

| # | Agreement | Source |
|---|---|---|
| A1 | Core thesis is sound: MusicBrainz identity, providers as availability, separate Stereo/Spatial(Atmos)/Video roots. Keep Apple/TIDAL/Deezer, edition curation, AcoustID for manual import. | Study 0.1, Review ES-1/5 |
| A2 | Slowness is cumulative, not one bug: single-writer SQLite with long holds, serial scan, fixed per-artist chain, low download parallelism, serial tagging. | Study 3.1, Review ES-3/6 |
| A3 | The schema is overbuilt; clean slate allows a large cut. | Study 3.1.1, Review §1 |
| A4 | Dashboard `LibraryMaintenancePanel` is the wrong place; rename/retag exist on Library/Artist/Album. | Study §5, Review §5 |
| A5 | Do not adopt Tidarr; keep the direct `tiddl` route. | Study §4, Review §3 |
| A6 | Edition model: deterministic default (most common track count, then running order, then duration envelope), hard contradiction rules, Picard-style ID tier confirmation, ISRC fallback. Unify the two local file matchers. | Study 2.5, Review §2 |
| A7 | Lidarr's "refresh then scan only if something changed" rule is missing/unclear and should be added after checking where it already lives. | Study 3.1.3, Review §4 |
| A8 | Measure before optimising; phase timings for scan/refresh/download; list biggest tables and longest write holds. | Study §8, Review §4 |
| A9 | Roadmap order: 1 solid fast basics, 2 manual-import repair, 3 automatic artist updates and gap filling, 4 discovery, 5 playlists and players. | Both |
| A10 | Aurral and AurralBrainz: ideas only, no code, no hard dependency; AurralBrainz data/model licence still unchecked. | Study §9 |

## 2. Where they conflict, and my decision

| # | Conflict | Study | Gemini review | **Decision and rationale** |
|---|---|---|---|---|
| C1 | Baseline table count | 131 tables, 216 indexes (from repo docs, not re-measured) | 85 authored tables (101 `sqlite_master` rows incl. FTS shadows), 208 explicit indexes, 46 triggers, by executing `initDatabase()` | **Use Gemini's executed numbers as the baseline**, mark the study's as stale docs. The target (~36-40 tables) is a hypothesis: it becomes real only after a per-table reader/writer matrix (the `SCHEMA_41_AUTHORITY_CUTOVER.md` method). No table is dropped without that list. |
| C2 | Concurrency architecture | Keep the write gate, shrink write blocks, measure first | Collapse to one single-writer worker, retire SharedArrayBuffer/Atomics fabrics (L, medium risk) | **Measure first, hotfix second, rewrite last.** Do the cheap hot-path fixes (C-fix list in Phase 1) and the schema diet. Decide on the single-writer rewrite only if post-fix timings still show write-lock stalls. Rationale: the clean-slate schema change will remove many triggers and writers anyway, so a lock rewrite before it is wasted work. |
| C3 | UX scope | Remove panel now, small | Full Lidarr IA (Library / Wanted / Activity / Settings / System) + NavDrawer | **Both, in order.** The overarching goal is a full GUI/UX redesign (Robert, t643u). Slice 1 is the small panel removal plus relocating its 4 actions (S, low risk) so it ships now. The full IA is written as a UX spec first (wireframes per page, one PR), then built page by page. No NavDrawer work before the spec is agreed. |
| C4 | Playlists | Read playlists from Plex/Jellyfin, show gaps; no own playlist system | New `Playlists`/`PlaylistTracks` tables, provider/ListenBrainz sync, `.m3u8` export | **Study's lean version first** (subtract-before-add; new tables only if the read-only view proves insufficient). `.m3u8` export stays a Phase 5 option. |
| C5 | Catalog size vs schema | Store only what you follow; do not mirror the whole MB discography | Mostly schema/index diet | **Both.** #179/PR #186 already stopped mirroring unmonitored catalogs; verify on the live-sized dataset (measurement step) before the schema cut so the cut targets real hot tables. |
| C6 | Download parallelism | Per-provider limit configurable, cache token prep per session | Add persistent `tiddl` worker, multi-URL batching | **Limit and token caching first** (small). Persistent worker only if phase timings show spawn cost dominates. |
| C7 | Media Servers | Not mentioned | Backend already built (Plex/Jellyfin notifier); expose in Settings | **Adopt**, it is S effort and already built; part of the UX slice. |
| C8 | Discovery depth | Similar artists, "appears on", fresh releases, all optional | Release calendar, ListenBrainz similar artists, optional user-token import | **Study's scope** (optional, switchable). ListenBrainz user-token import deferred until Phase 4 is in use. |

## 3. Overarching vision

Discogenius becomes a finished, Lidarr-like music manager whose differences are strengths: MusicBrainz identity with curated editions, streaming providers (TIDAL, Apple Music, Deezer, YouTube Music) as availability, a separate Atmos library, quality-aware upgrades.

Principles, in order:
1. **Deletion first.** Every agent removes or adapts code, schema and UI before adding. Each PR states what it deleted. Dead tables, duplicate matchers, redundant refresh passes go before features.
2. **Fast basics.** Library scan, refresh, download and retag feel instant; long write holds are measured and gone.
3. **One mental model.** Lidarr vocabulary and information architecture: Library, Wanted (missing, upgrades), Activity (queue, history, tasks), Settings, System. Pure Fluent UI v9, no custom design system.
4. **Best of all references, as ideas.** Lidarr (skip rules, distance score, manual import), Picard (ID tiers, adaptive per-host rates), Aurral (edition default, contradiction rules, stale-while-revalidate cache), Jellyfin (bounded concurrency, playback reasoning), Tidarr (nothing beyond error patterns). Never import code from `.ref_*`.
5. **Clean slate.** A fresh DB is the target; no migrations or shims.
6. **Safe by default.** Destructive housekeeping is dry-run first (#140). Never touch user media paths or the host DB from agents.

## 4. Phased backlog

Effort S/M/L, risk L/M/H. "NEW" = issue to be created (not created by this PR).

### Phase 0: stabilise the workflow (this week)
| Item | Action | Effort |
|---|---|---|
| Agent workflow: add `timeout-minutes` (e.g. 120) per job; fix Cursor-dispatch exit 22; refresh `AGENT_QUOTA_STATUS` var (stale since 2026-11-03); keep model/effort in repo vars (`CLAUDE_EFFORT=high`, `GEMINI_MODELS` now `gemini-4-neon-medium ...`) | NEW (S) | S |
| Cancel stuck Gemini run 47136866745 (4.5 h, no output) | Robert's call | n/a |

### Phase 1: solid, fast basics
| Order | Item | Maps to | Effort/Risk |
|---|---|---|---|
| 1.1 | Measure: scan/refresh/download phase timings, write-hold stats, biggest tables, EXPLAIN-plan tests | NEW | S / L |
| 1.2 | Hot-path fixes: batch the per-file `UnmappedFiles` delete (`library-scan.ts:1328`), single-pass root index, `ArtistStatistics` once per artist, one ffprobe, cache cover resize | NEW | S-M / L |
| 1.3 | UX slice 1: delete `LibraryMaintenancePanel` from Dashboard; move rename/retag-all to Library toolbar menu, Delete Unmapped to `/unmapped`, Clean Orphans to System tasks; rename Dashboard nav to Activity; expose Media Servers in Settings | NEW | S / L |
| 1.4 | Refresh-then-scan skip rule (check existing `filter: known` and `refresh-policy.ts` first) | NEW | S / M |
| 1.5 | Download: sane default concurrency + per-provider limit in settings, token prep cached per session, phase timings in history | NEW | S-M / M |
| 1.6 | Housekeeping safety re-land with dry-run | **#140** (keep, P1) | M / M |
| 1.7 | DB lock residue (artwork recovery, DownloadMissing) | **#188** (keep P2; re-assess after 1.1/1.2, may be superseded by schema/lock work) | S-M / M |
| 1.8 | Schema audit: per-table reader/writer matrix and delete list | NEW (epic) | M / L (audit only) |
| 1.9 | Clean-slate schema + trigger removal (single baseline, no `domain-baseline.ts` split) | NEW (after 1.8) | L / M-H |
| 1.10 | Retag/rename estimate step ("N files, about X h") and artwork-cache cap (97 GiB measured in `RUNTIME_FOUNDATION_REVIEW.md`) | NEW | S / L |
| 1.11 | UX spec: full Lidarr-like IA, per-page wireframes, Fluent UI v9 only (docs PR), then page-by-page build | NEW (epic) | M / L |
| 1.12 | Single-writer worker rewrite | NEW, **decision gate** after 1.1/1.2/1.9 | L / H |

### Phase 2: manual-import repair
| Item | Maps to |
|---|---|
| Unify `folder-auto-import-plan.ts` (`lidarr-distance.ts`) and `identification-service.ts` into one engine; edition key; contradiction/silence rules; Picard ID-tier confirm/veto | NEW (M) |
| Unmapped Files page with live re-scoring and bulk ignore/delete (Lidarr manual import model) | NEW (M) |
| ISRC to recording fallback | NEW (S) |
| Preview of monitoring rules ("what would be downloaded and why") | NEW (S) |

### Phase 3: automatic artist updates and gap filling
| Item | Maps to |
|---|---|
| Followed artist, new release, hourly missing-track search, max one try per day | NEW (M) |
| YouTube Music Premium: show Premium/Free, store delivered bitrate, upgrade YouTube files below 192 kbps when Premium (no provider-priority change) | **#198** (keep; branch `agent/issue-198` has WIP; the Cursor fallback dispatch failed twice with exit 22, so nothing is running) |
| Deezer/Amazon/YouTube URL identity fixes, pre-tag post-download validator | NEW (S-M) |

### Phase 4: discovery (all optional and switchable)
Release calendar, similar artists (ListenBrainz MBID), "appears on". AurralBrainz data licence check first. NEW epic (M).

### Phase 5: playlists and players
Read playlists from Plex/Jellyfin and show gaps (C4), Media Servers reconciliation, then optional `.m3u8` export. NEW epic (M).

### Existing issues and PRs: proposed disposition (nothing closed or merged by this PR)
| # | Title | Disposition |
|---|---|---|
| PR #196 | Gemini design review | **Merge after review** (docs-only). Before merge, correct nothing in it; this synthesis records the table-count conflict (C1). |
| #195 | Design review request | **Close** when #196 merges (PR says "Closes #195"). |
| #197 | Code review (Claude) | **Keep, re-trigger** after quota (see section 5). Scope the re-run to what this synthesis flagged "not verified" plus the areas not covered by #196 (job/command system, API, frontend per page, test coverage). |
| #198 | YouTube Premium upgrade | **Keep** (Phase 3). Re-trigger with lower effort when quota is back; not blocked by the reviews. |
| #188 | DB locked residue | **Keep**, P2; fold into 1.7; **supersede** if the single-writer decision (1.12) is taken. |
| #140 | Stray cleanup re-land | **Keep**, P1, with dry-run default off (as in the acceptance criteria). Start after 1.2 so it does not conflict with scan changes. |
| This synthesis PR | | **Merge after review** (docs-only). |

## 5. Consensus process and quota

Agent reviewers are asked for agreement or objections only, per decision ID (A1-A10, C1-C8, phase order, disposition table). Brief, docs-only, no code, no new PR.

- Gemini quota is expected back about 20:00 and Claude about 20:50 (Europe/Amsterdam, 3 Dec 2026), per the Claude log (`resets 7:50pm UTC`).
- Triggering before that wastes a run and re-triggers the failover chain (Gemini then Cursor, and the Cursor dispatch currently fails with exit 22). Therefore the review request is in the PR body and comments are posted only after quota is back.
- Both reviews should read `docs/design-review/2026-12-synthesis.md` and reply with one comment each. Disagreements are resolved by the product owner (Robert) in the PR.
- Recommended model/effort for these reviews: Gemini `gemini-4-neon-medium` (repo var `GEMINI_MODELS`), Claude `CLAUDE_EFFORT=high`.
