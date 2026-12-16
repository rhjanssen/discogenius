# Downtime sprint, 16–23 Dec 2026

Discogenius is stopped on Primula for about a week while the HDD pool restores
Immich and runs a Buddy Backup. Nothing is deployed during the sprint. The goal
is one release (2.31.0) that is ready to deploy the day Robert says the app may run
again, and that is clearly better on stability, disk load, function and UI.

Product owner: Homelab Bot (for Robert). Agents: GitHub Claude (`agent:claude`)
and Gemini (`agent:gemini`), **one at a time**, medium effort. No Cursor cloud agents.

## Evidence this plan is built on

- Production logs 6–15 Dec (2.30.0 → 2.30.6, read-only):
  - 2.30.6 still logs the download-worker watchdog loop: 119 stale-execution
    errors and 113 `Failed to relay queue kick to download worker` on 9 Dec alone.
    Command #49605 was flagged 99 times. #48821, the stranded import 2.30.6 was
    meant to recover, was flagged 135 times before that.
  - On 15 Dec the startup health check reports expired leases, 8 overdue tasks and
    2 stale imports.
  - Writer-mutex holds of 66 s by `provider-auth:needs-reauth`, 25 s by
    `provider-auth:ok` and 23 s by `download:progress`. Those writes are a single row
    each, so the time is spent waiting on something other than SQLite inside the gate.
  - Slow UI reads: `/api/v1/stats` 5.9 s, `/api/v1/queue` 4.1 s,
    `/api/v1/provider` 2.7 s, `/api/v1/artist` 2.2 s, `/system/status` 67 slow hits.
- `docs/handover/known-issues-and-3.0.md` §2–§6: six write APIs, unbounded
  `queueBatchedWrite` batches, whole queue admission inside one write gate.
- Disk layout on Primula: `HDDs/Downloads`, `HDDs/Music` and `HDDs/Applications` are
  **separate ZFS datasets** on the same raidz1 of 3 HDDs. A "move" from `/downloads` into
  the library is a full copy plus a delete. Every album is written to the HDDs at least twice.
- `docs/handover/ui-redesign-fluent.md` §8 (rollout U1–U8) and the UX audit.

## Must (the release is not done without these)

| # | Item | Why first |
|---|---|---|
| M1 (#251) | **Download/import worker liveness**: end the watchdog → terminate → relay-kick failure loop; a stuck command converges once (finish, repark with cap, or fail visibly) without manual DB edits. | Stability. It is the top error in prod on the current release and it makes the queue look dead. |
| M2 (#252) | **Writer gate hold budget**: no network, file or `await` work inside the write gate; cap batch size; take queue admission out of one long write; a hold-budget test that fails CI when a label holds > 250 ms. | Stability and efficiency. Long holds are what expire leases and feed M1. |
| M3 (#253) | **Write each album once, into its final place**: stage downloads on the same dataset as the target library (rename, not copy); write tags, art and lyrics before the final rename; no rescan or re-tag of an album Discogenius just imported. Measure bytes written per imported album. | Efficiency, Robert's explicit ask: stop hammering the HDDs. |
| M4 | **Release candidate gate**: 2.31.0 built and tested on a copy of the production DB (taken only while the app is stopped, never the live file), with a boot + migration + queue-drain check. Not deployed until Robert says so. | Deploy day must be boring. |

## Should

| # | Item | Why |
|---|---|---|
| S1 (#254) | **Fast UI reads**: `/stats`, `/queue`, `/queue/details`, `/provider`, `/artist`, `/system/status` under 300 ms p95 on the 168k-file clone (paginated, slim DTOs, counters). | The UI feels broken mostly because it waits. Also a prerequisite for U4–U6. |
| S2 (#255) | **UI U1 + U2 from the Fluent plan**: one UltraBlur background owned by the shell, no glass/`backdropFilter` hacks (15 files today), contrast test; NavigationView-style adaptive nav, header with back + search, **no placeholder routes**. | Fixes the "clusterfuck" feel across every page at once, before page rewrites. |
| S3 (#256) | **Live smoke tests (manual only)**: `yarn --cwd api test:live` that does a handful of metadata calls per provider with the real tokens; run only via the `Live provider smoke` workflow. | Real-provider confidence without hammering accounts. |
| S4 | **Sidecar and lyrics writes**: write `.lrc`/sidecars once per album, skip unchanged files by hash; bounded `lyrics:index-sidecar` batches. | Many small scattered writes today. |

## Could

| # | Item |
|---|---|
| C1 | UI U3–U4: page templates and the Album page on template A (Plexamp layout, editions drawer). |
| C2 | Cost-based set-cover planner (#242 design) behind a setting, compared on the prod clone against the current planner. |
| C3 | `history_events` retention/pruning and the lean provenance columns (#243 §7). |
| C4 | Fold the executor pass-through wrappers and wake the executor on enqueue instead of polling every 250 ms. |

## Order of work and agent routing

Robert (16 Dec): the UI feels clunky partly because the functionality under it is not there
yet. Backend, DB and file-I/O work therefore comes first or runs in parallel, and UI polish
builds on it.

1. **Foundation (now, in parallel on separate code areas):** M1 worker liveness
   (download processor), M3 write-once import (organizer/file I/O). Then M2 writer-gate
   budget, then S1 fast reads (the UI's data layer). S4 sidecars follows M3.
2. **UI on top (starts once S1's PR is open):** S2 (U1 foundations + U2 shell), then C1
   (templates, Album page). Pages that depend on slow endpoints wait for S1.
3. **M4 release gate** closes the week. No deploy until Robert says so.

Routing: **Gemini** (Antigravity, medium) for backend/stability/efficiency issues and as
second reviewer of UI PRs; **Claude** (Opus, medium) for GUI/Fluent issues. One agent per
issue at a time; no Cursor. Exception: M1 was already started on Claude before the
routing rule; it finishes there and Gemini reviews it.

## Test approach

- **Default: recorded fixtures and mocks.** `yarn ci` never calls a real provider.
- **Live smoke: manual and rare.** The `Live provider smoke` workflow
  (`.github/workflows/live-smoke.yml`) materialises the provider credentials from repo
  secrets into a throw-away config dir and runs metadata-only checks. No downloads, at most
  a few requests per provider. GitHub runners are mostly in the US, so TIDAL, Deezer and
  Apple can geo-block or flag the account; keep it to one run per PR that really needs it.
- **Agents never see provider tokens.** The agent jobs do not get the `DG_*` secrets.
  An agent that needs a live check runs `gh workflow run live-smoke.yml` and reads the result.
- **Production data**: only a copy of a DB backup from `config/Backups`, never the live DB.

## Definition of done for every item

CI green, a regression test that fails on `main` and passes on the branch, HANDOFF.md
updated, and for M2/M3/S1 a before/after number from the measurement named in the issue.

## Status, 16 Dec 23:50

| Item | State |
|---|---|
| M1 (#251) | Merged, PR #258 |
| M3 (#253) | Merged, PR #257 |
| S1 (#254) | Merged, PR #260 (re-measured on the 168k-file fixture: all endpoints < 300 ms) |
| S2 (#255) | Merged, PR #259 |
| M2 (#252) | First Gemini run hit the 120-minute job timeout without pushing; restarted on Gemini 23:3x with "push WIP early" |
| S3 (#256) | Queued for Gemini after M2 |
| S4 | Not started; after M2 (same write paths) |
| #140 stray cleanup / reconciliation re-land | Kept open, queued after M2 and S4 (backend) |
| Product vision (#218, PR #219) | Merged |
| #235, #227 | Closed as completed; #230, #228 closed as superseded by #252 |

## Exploratory pass 1 (17 Dec 00:50, local box, seeded 168k fixture, Playwright, Chrome; 13 routes × 390/1440 × light/dark)

No page errors and no layout overflow; no API call slower than 800 ms in the UI. Findings:

| # | Finding | Severity | Status |
|---|---|---|---|
| E1 | Startup lock pass in `library-user-decisions.ts` held the writer 14–23 s on every boot (correlated EXISTS, O(n²)) | High | Fixed in #263 (22.9 s → 8 ms, same rows) |
| E2 | Queue and history rows show broken-image icons when a cover is missing | Medium | Fixed in #264 |
| E3 | Status: tiddl badge shows "Unavailable" in green | Low | #265 |
| E4 | Artist/album 404 shows "Failed to load" + Retry | Low | #266 |

Noise, not bugs: aborted SSE streams on navigation; cover 404s, because the fixture has no images.
Next: interaction flows (search, add artist, import, settings save, queue reorder) and agent exploratory passes (Claude: UI, Gemini: backend), one at a time once #262 and #256 are done.

Owner hold (17 Dec 00:46): live-smoke.yml is disabled; no live provider calls (especially YouTube Music) until Robert lifts the hold.
