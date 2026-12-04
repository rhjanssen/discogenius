# Discogenius product vision and target architecture (December 2026)

Issue #218. Docs only. This is the umbrella design for the next stretch of work. Every later
issue should name the section and slice of this document it implements.

**Precedence.**
1. `docs/design-review/2026-12-decisions.md` stays **binding** for product rules: keep
   UltraBlur, deletion-first, do not drop data or tables only because they are unused,
   the playlist and second-order artist model, discovery defaults, one-click add,
   `CLAUDE_EFFORT=medium`, and the interest in an in-app player. Where this document and
   the decisions file disagree, the decisions file wins.
2. This document **supersedes the phase list in `2026-12-synthesis.md` §4**, and the
   roadmap tables in the Gemini review, the Claude code review and the UX comparison,
   wherever they conflict. Their findings stay valid as evidence.
3. `AGENTS.md` stays binding for engineering rules.

**Evidence conventions.**
- `path:line` without a prefix is this repo on `main` @ `e2568e86`.
- `.ref_lidarr/…` and `.ref_aurral/…` are the local reference checkouts.
- `#217:` refers to PR #217 (branch `agent/issue-208`, not merged). `#213:` and `#212:` refer
  to those branches.
- *Assumption* marks anything I did not trace in code or measure.
- Nothing here was live-verified. The cloud runner has no LAN access, no provider tokens and
  no `tiddl`.

**Base references.** Lidarr and Aurral are both primary. Lidarr is the model for a complete,
well-structured library, and for how a library manager stores, batches and schedules work.
Aurral is the model for making it easy to add new music, and for keeping a Node +
better-sqlite3 app fast. That is the same stack as ours, which makes Aurral the closer
backend reference. Picard, Tidarr, tiddl, Jellyfin and Fluent UI are secondary. We take
ideas from them and copy no code.

---

## 0. Summary

1. **The product exists; its shape does not.** Discogenius already does the hard parts:
   MusicBrainz identity, edition curation, mono-provider acquisition plans, Atmos and video
   roots, provider adapters, import and tagging. The trouble is that each part was built
   as a separate fix. The result is five pages carrying a dashboard, 1,907 statements
   prepared at the call site, five write APIs and three live-update channels. The vision
   does not add a new product. It gives the existing product one shape.
2. **Strategy.** The goal is a complete, curated, offline library in three roots: Stereo,
   Spatial and Video. It should be filled automatically from streaming providers, and new
   music should be as easy to find and add as on a streaming service.
3. **Structure.** The app follows Lidarr's information architecture: Library, Wanted,
   Activity, Settings and System. It adds Aurral's Discover and Lists, one global search
   with a one-click `+`, and a persistent player bar. Artists come in three states:
   **followed**, **in library but not followed** (second-order), and **catalogue only**.
   Every artist page shows the full discography, whichever state the artist is in.
4. **Backend diagnosis.**
   - **DB lock-ups** happen because one process-wide writer mutex is shared by the HTTP
     event loop, 3 command workers and a download worker. Writers hold it for whole
     work units. The HTTP thread cannot wait for it, so it fails fast with `SQLITE_BUSY`.
   - **Inefficient reads and writes** happen because work scales with library size, not
     with change. Statistics are recomputed 5 times per artist refresh, the whole pipeline
     runs when nothing changed, statements are prepared at each call site, and #217 lists
     six full scans on hot paths.
   - **Too little caching** happens because there is no cache primitive and no
     domain-event invalidation. Each service grew its own ad hoc cache, or a worker
     thread, to hide a slow read.
5. **Target backend.** *Avoid writes* (Aurral), *batch and diff the writes that remain*
   (Lidarr), keep *one* write path with a hold budget, serve hot reads from in-memory
   read models invalidated by domain events, and push one SSE stream that only
   invalidates queries. The lean option first: keep the existing admission mutex and
   shrink everything around it. A dedicated writer thread is a later decision gate, taken
   only if the measurements still show stalls.
6. **Roadmap.** 30 small slices in six phases (§11). Measure and subtract first. Then the
   fast core. Then the shell and pages, downloads and providers, Discover, and Lists. Each
   slice has acceptance criteria and a measurement that proves it.

---

## 1. Strategy plane: user needs and product goals

### 1.1 Who it is for

One operator: a self-hoster on a NAS or homelab. They listen through Plex/Plexamp or
Jellyfin and want to own their music offline. They are technical but do not want to babysit
jobs. They accept streaming providers (TIDAL, Apple Music, Deezer, YouTube Music, Amazon,
Spotify) as the source. They want Dolby Atmos and music videos kept separate from stereo.
Single user; no social features.

### 1.2 User needs, in priority order

| # | Need | What "good" looks like |
|---|---|---|
| N1 | **Complete library** | Every release I follow is present, in the best quality available, in the right edition, once. Missing items say *why* (not available on any provider, waiting, failed). |
| N2 | **Correct library** | Right identity (MusicBrainz), right tags, right paths, no surprise deletions, user decisions never overridden by automation. |
| N3 | **Low effort** | Add an artist in one click. New releases and upgrades arrive without my intervention. |
| N4 | **Easy discovery** | Like a streaming service's Discover: fresh releases, what is popular overall and in a genre, lists I can follow. Adding from there is one click. |
| N5 | **Responsive** | The UI never freezes, even during a full scan or a 300-album refresh. Long work is visible as a task with progress. |
| N6 | **Trust** | Before something happens I can see what will happen (rename/retag preview, what will be downloaded and why). After, I can see what happened (history). |
| N7 | **Listen in place** | Play what I own (and preview what I do not) without leaving the app. Plex/Jellyfin stay the main players. |

### 1.3 Product goals and success metrics

All targets are proposals for the PO to confirm. Each one is measurable with the #217
instruments (phase timings, write-lock stats by label, EXPLAIN-plan tests) plus a small
HTTP latency probe (slice S1).

| Goal | Metric | Target (proposal) |
|---|---|---|
| Responsive UI | HTTP p95 for `GET /api/v1/artist/:id/page` and library list while a `RescanFolders` and a `RefreshArtist` run | < 200 ms |
| No lock errors | `SQLITE_BUSY` reaching a route response or a failed command | 0 |
| Short write holds | Max hold per write-lock label (`#217: runtime.commands.sqliteWriteLock.byLabel`) | < 250 ms; p99 < 50 ms |
| Work scales with change | Refresh of an artist with no upstream change | 0 catalogue writes, no scan, no curation, 1 statistics pass |
| Fast add | `POST` add-artist response time; time to first discography paint | < 100 ms; < 1 s from cached catalogue |
| Hot paths use indexes | `KNOWN_FULL_SCANS` entries in `hot-query-plans.test.ts` (#217) | 0 |
| Completeness is visible | Wanted → Missing shows every monitored item without a file, with a reason | 100% of monitored editions/tracks |

### 1.4 Non-goals

- Not a Plex/Jellyfin replacement. The player is for checking and previewing; there is no
  server-synced queue, scrobbling or casting (Aurral deep dive §d).
- No torrent, usenet or Soulseek indexers.
- No social features, multi-user, news, concert listings or "Wrapped" (Aurral extras).
- No third-party plugin marketplace or forked plugin processes (Aurral deep dive §b).
- No provider-only catalogue features (AGENTS.md). Provider `ArtistTopTracks` stays only
  until ListenBrainz replaces it (decisions §8).

### 1.5 Positioning

Lidarr's library discipline, plus Aurral's ease of adding, plus streaming providers as the
source, plus separate Atmos and video roots. The differentiators to protect are the four
authorities (AGENTS.md), edition curation with deduplication, mono-provider acquisition
plans, and the Atmos/stereo separation.

---

## 2. Scope plane: inventory (what works, what is messy, what goes)

Deletion-first: this table is the inventory. §10 says what to do with each backend module;
§11 orders the work. Status: **Works** (keep, maybe polish), **Messy** (works but costs
too much to change or run), **Buggy** (known wrong behaviour), **Goes** (delete).

### 2.1 User-facing features

| Area | Today | Status | Evidence | Direction |
|---|---|---|---|---|
| Shell / navigation | Top bar with search and 4 links | Messy | `app/src/components/Layout.tsx:517-614` (links 525-599) | Fluent `NavDrawer` IA (§3.1); #212 |
| Library (artists, albums, tracks, videos) | Tabs, grid/list, selection tools | Works / Messy | `app/src/pages/Library.tsx` (1,841 LOC), `pages/library/*` | Keep; split per tab during rewrite |
| Artist page | Server-built module rows: Top Tracks, then 12 release-type buckets, Appears On, Videos | Works / Messy | `api/src/services/music/artist-query-service.ts:1414-1440`; `app/src/pages/ArtistPage.tsx` (2,022 LOC) | Keep the order; add artist state (§3.2); remove the load waterfall |
| Artist page load | Summary first, then albums, tracks and videos (waterfall) | Messy | `app/src/hooks/useArtistPage.ts:23-76` (`enabled: … summaryQuery.isSuccess` at 46, 63, 76) | One parallel load |
| Browse a catalogue artist | Writes catalogue rows and fetches artwork on read | Buggy (slow, write contention) | UX comparison §4.1; fixed on #213 | #213 |
| Album page and editions | Hero, editions summary bar, Stereo/Spatial tabs, track list; editions dialog | Works / Messy | `app/src/pages/AlbumPage.tsx:1711-2012`; `pages/album/ManageEditionsDialog.tsx` (684) | Inline edition preview (§4.3) |
| `ReleaseSwitcher` | 857 LOC, only its test imports it | Goes | Code review D10 | #212 deletes it |
| Video page | Hero, playback, monitor, album link | Works | `app/src/pages/VideoPage.tsx` (957) | Keep |
| Search and add | Local then remote (serial), serial artwork loop | Buggy (slow) | UX comparison §4.1 | #213; one-click `+` (decisions §6) |
| Dashboard | Stat cards, maintenance panel, then Queue / Activity / Manual import tabs | Goes (split) | `app/src/pages/dashboard/Dashboard.tsx:641-653, 741-766` | Activity, System and Unmapped pages |
| Library maintenance panel | 4 library-wide buttons | Goes (do not move) | `Dashboard.tsx:653`; decisions §3 | #212 deletes it |
| Manual import / unmapped | Dashboard tab and modal; three local-file matchers | Messy | `ManualImportTab.tsx` (1,184), `ManualImportModal.tsx` (910); code review §3.3 | `/unmapped` page plus one scorer |
| Wanted (missing, upgrades) | No page; the upgrader runs as a task | Missing | `api/src/services/commands/scheduler.ts:624` ("Check Upgrades") | New page, built on existing queries |
| Activity (queue, history) | Dashboard tabs | Works / Messy | `pages/dashboard/QueueTab.tsx` (1,682), `QueueHistoryPanel.tsx` | Move to `/activity/*` |
| System status | Health, stats, unmatched artists | Works | `app/src/pages/StatusPage.tsx` (757) | Keep; add Tasks |
| Scheduled tasks | 7 tasks run, not shown as a table | Missing UI | `scheduler.ts:582-624` | System → Tasks |
| Settings | 10 scroll-spy sections | Works | `app/src/pages/SettingsPage.tsx:71-82` | Keep; add Media Servers; merge provider auth |
| Provider auth | Separate `/auth` page (1,705 LOC) | Messy | `app/src/pages/Auth.tsx` | Dialog launched from Settings → Providers |
| Media servers (Plex/Jellyfin notify) | Backend only | Missing UI | `api/src/routes/media-servers.ts` | Settings section |
| Player | Inline `AudioPlayer` per track row; playback stops when you navigate | Messy | `app/src/components/TrackList.tsx:1130` | Global player bar (decisions §11) |
| Discovery | None. 0 ListenBrainz references in `api/src` | Missing | `rg -i listenbrainz api/src` | Discover (decisions §9) |
| Followable lists / playlists | None | Missing | — | Lists (decisions §10) |
| Artist top tracks | Provider popularity | Keep for now | `artist-query-service.ts:1414-1420`; decisions §8 | Replace with ListenBrainz, then delete |
| Backups | Online backup, keeps the last 7 | Works | `api/src/services/commands/runtime-maintenance.ts:493-541` | Keep; add staged restore (Aurral) |
| Housekeeping | Re-land with dry-run | Pending | #140 | Keep |

### 2.2 Backend capabilities

| Area | Status | Evidence | Direction |
|---|---|---|---|
| Canonical catalogue (MusicBrainz via Servarr or local MB) | Works | `api/src/services/catalog/*`, `services/metadata/servarr-metadata.ts` | Keep; add a response cache (§9.3) |
| Typed provider matches, matcher, replay | Works | AGENTS.md; `provider-track-matcher.ts` | Keep; small Aurral heuristics (§9.6) |
| Edition curation and acquisition plans | Works | `acquisition-plan-optimizer.ts` | Keep |
| Command queue, leases, file journals | Works / Messy | `services/commands/*`; code review D1-D4 | Keep the core; delete dead commands and wrappers |
| Write admission (mutex, gate, disk admission) | Messy, source of lock errors | §7 | One write path (§9.1) |
| Library scan | Messy (serial, files opened 2-4 times) | Code review §3.3 | Rewrite the inner loop |
| Refresh pipeline | Messy (runs everything; statistics 5 times) | §7.3 | Lidarr skip matrix |
| Download processor | Messy (4,216-LOC file; one job per provider hard-coded) | Code review §3.5 | Split along Lidarr's seams |
| Tagging, rename, organize | Works / Messy (two move paths) | Code review §3.4 | One move primitive |
| Live updates | Messy (window event bus, 2 SSE streams, polling) | §7.5 | One SSE stream that invalidates queries |

---

## 3. Structure plane: information architecture and flows

### 3.1 Navigation

Lidarr's sidebar (`.ref_lidarr/frontend/src/Components/Page/Sidebar/PageSidebar.js:21-172`:
Library, Calendar, Activity, Wanted, Settings, System) is the skeleton. Aurral adds
Discover and Lists (`.ref_aurral/frontend/src/components/Sidebar.tsx:113-138`). Built with
Fluent `NavDrawer`, `NavCategory` and `NavSubItem`
(`.ref_fluentui/packages/react-components/react-nav/`).

```
[≡] Discogenius        [ Search artists, albums, tracks, MBIDs …  ]      [provider notice]
┌──────────────────────┬───────────────────────────────────────────────────────────────┐
│ Library              │                                                               │
│   Artists · Albums · │                        page content                           │
│   Tracks · Videos    │                                                               │
│   Unmapped files (3) │                                                               │
│ Discover        (D)  │                                                               │
│ Lists           (L)  │                                                               │
│ Wanted               │                                                               │
│   Missing · Upgrades │                                                               │
│ Activity             │                                                               │
│   Queue (5) · History│                                                               │
│ ──────────────────── │                                                               │
│ Settings             │                                                               │
│ System               │                                                               │
│   Status · Tasks     │                                                               │
├──────────────────────┴───────────────────────────────────────────────────────────────┤
│ ▶  Title — Artist        ━━━━━━━━━○──────  1:23 / 3:45   🔊  ☰ queue                  │  global player bar
└──────────────────────────────────────────────────────────────────────────────────────┘
```

Rules:
- **A nav item appears only when its page exists.** Discover (D) appears when
  `discovery.enabled` is on (default on, decisions §9) *and* the page has shipped. Lists (L)
  appears once Lists ships. No placeholder pages (this changes #212, §11).
- **Running and queued commands live under System → Tasks**, next to scheduled tasks, as in
  Lidarr (`.ref_lidarr/frontend/src/System/Tasks/Tasks.js:12-13`: Scheduled and Queued).
  Activity is only about media: the download queue and history. This differs from the UX
  comparison §3.1 (which put a Tasks tab under Activity). *Proposal for the PO.*
- Order: Library first (owning is the product). Discover second (adding is the second job).
  Aurral puts Discover first (`Sidebar.tsx:113-138`); Lidarr puts Library first. We follow
  Lidarr.
- Redirects: `/library` → `/`, `/dashboard` → `/activity/queue`.
- Wanted has no Calendar. Lidarr's Calendar becomes Discover → **Fresh releases**, which
  covers both followed artists and global new music.

### 3.2 Entities in the user's terms

| User term | What it means | Backing data today | Change |
|---|---|---|---|
| **Followed artist** | I want everything (by policy); new releases arrive automatically | `LibraryArtists` with `policy IN ('all','new')` (`api/src/database/schema/library-v41.ts:95-114`) | None |
| **Library artist, not followed** (second-order) | Some of their music is in my library, for example from a compilation, a feature or a list. Nothing more is fetched automatically | `LibraryArtists.policy = 'none'` already exists as "pause" (`api/src/services/music/managed-artists.ts:448`) | Record *why* in the existing `library_origin` column (`library-v41.ts:104`, default `'user'`), for example `'track'`, `'album'` or `'list'`. It already carries `'musicbrainz-credit'` for credit-based rows (`managed-artists.ts:429-430`). No new table |
| **Catalogue artist** | Not in my library; browsable | Nothing in SQLite once #213 lands (in-memory catalogue cache) | None |
| **Monitored album / edition** | I want this release (group) | `LibraryAlbums` / `LibraryEditions` (`library-v41.ts:116-206`) | None |
| **Wanted track** (track-only) | I want this single recording, not its album | **Lean:** a `DownloadQueue` row with `media_kind = 'track'` (`api/src/database/schema/commands.ts:132-160`), then `TrackFiles` once owned | See below |
| **List** | An external list I follow (ListenBrainz, provider playlist, chart) | None | New (Lists phase) |

**Second-order artist model: lean option first.**
1. A followed artist is `LibraryArtists.policy IN ('all','new')`. A second-order artist is
   `policy = 'none'` with `library_origin` set to the reason it exists. There is no schema
   change: the column exists and its CHECK-free `TEXT` already allows new values.
2. The monitoring cycle and new-release intake skip `policy = 'none'`. *Assumption:*
   whether every intake path checks the policy is not traced; slice S24 adds a test that
   a second-order artist's new album is never monitored.
3. A **track-only want** is a standalone `DownloadQueue` track row. Once the file exists,
   `TrackFiles` is the record. *Assumption:* a track row that turns out to be unavailable
   must survive as a "wanted" row so it shows in Wanted → Missing. If that is not true
   today, the **second option** is one table, `LibraryTracks(library_id, track_id,
   decision, source_kind, source_ref, added_at)`, following the `LibraryAlbums` rule that
   the row's existence *is* the want. Slice S24 decides by test, not by preference.
4. **No snowball** (decisions §9): adding a track never creates a followed artist, and
   similar-artist features never write `LibraryArtists`. A test asserts that the
   `LibraryArtists` row count does not change after any Discover action that is not an
   explicit follow.

### 3.3 Key flows

**F1. Add (follow) an artist: one click.** Decisions §6. Reference: Aurral `_addArtist`
writes one row and returns (`.ref_aurral/backend/services/libraryManager.ts:684-759`).
Lidarr's add form fields (`.ref_lidarr/frontend/src/Search/Common/AddArtistOptionsForm.js:57-172`:
root folder, monitor, monitor new items, profiles, tags) become the optional `…` dialog.

```mermaid
sequenceDiagram
  participant U as User
  participant UI as Search popover
  participant API
  participant Q as Command queue
  U->>UI: click + on artist
  UI->>API: POST /artist {mbid}  (defaults from Settings)
  API->>API: upsert ArtistMetadata + LibraryArtists (1 short write)
  API->>Q: enqueue RefreshArtist(monitoring-intake)
  API-->>UI: 202 {artistId, commandId}   (< 100 ms)
  UI->>UI: navigate to artist page, render from catalogue cache
  Q-->>UI: SSE artist.metadata.ready → artist.providers.ready → artist.curated
  Q-->>UI: SSE queue.* as downloads start
```

**F2. Browse a catalogue artist and add parts of it.** Decisions §10 (full discography,
addable per album or track). The page reads the catalogue cache and writes nothing
(Aurral: `.ref_aurral/backend/routes/artists/handlers/details.ts:46-86`; #213). `+` on an
album monitors that album and makes the artist second-order (`policy='none'`,
`library_origin='album'`). `+` on a track creates a track-only want. "Follow" in the hero
switches the artist to `policy='all'`.

**F3. Follow a list** (Lists phase; decisions §10, focus 5b). Reference: Aurral import
modal (`.ref_aurral/frontend/src/pages/playlists/import/PlaylistImportModal.tsx:38-45,
649-660`: source, preview, keep synced, interval) and Lidarr import lists
(`.ref_lidarr/src/NzbDrone.Core/ImportLists/ImportListSyncService.cs:85-142`: collect,
bulk add, one bulk refresh; `ImportListDefinition.cs:10-16` monitor options).

```
Paste URL / pick source ─▶ Preview (N tracks: owned / available / not found)
  ─▶ Options: [x] Auto-download   When adding a track: (•) follow its artist  ( ) only these tracks
              Sync every [24 h ▾]   Target: [Stereo ▾]   [x] Write .m3u8
  ─▶ Follow ─▶ sync task (scheduled) ─▶ match to recordings ─▶ reuse owned files ─▶ queue missing
```

**F4. Add a track from a list or a page.** The default follows the whole artist
(decisions §10). The per-list or global setting "only these tracks" makes a track-only want
and a second-order artist.

**F5. A new release by a followed artist** (automatic; decisions §9 keeps auto-monitor and
auto-download on). The scheduled refresh picks only artists whose catalogue changed (Lidarr
`.ref_lidarr/src/NzbDrone.Core/Music/Services/RefreshArtistService.cs:415-447`). The skip
matrix applies (`:292-334`). Then: new album → curation → plan → download → import → media
server notify → SSE.

**F6. Import / unmapped files.** Scan → files without identity land in Unmapped → one scorer
proposes matches (Lidarr distance; code review D8) → review drawer → import. Reference:
Lidarr `.ref_lidarr/frontend/src/UnmappedFiles/UnmappedFilesTable.js:193-241` and
`InteractiveImport/Interactive/InteractiveImportModalContent.js`. Picard's best match with
a margin (`.ref_picard/picard/matching.py:671`).

**F7. Upgrade.** The "Check Upgrades" task (`scheduler.ts:624`) feeds Wanted → Upgrades
(Lidarr `.ref_lidarr/frontend/src/Wanted/CutoffUnmet/CutoffUnmet.js:149,166`) → download →
replace file → history.

**F8. Unmonitor and delete.** Unchanged from AGENTS.md: a user unmonitor writes
`LibraryUserExclusions`; with "remove unmonitored files" on, the files go immediately;
curation never deletes a file-owning edition on a stale match.

**F9. Play.** Play on any track, album or list → global player bar; local file first, provider
preview otherwise (`app/src/hooks/useTrackPlayback.ts`; Aurral deep dive §d).

---

## 4. Skeleton plane: page wireframes and ordering

Wireframes are layout only. Fluent component names are given where the choice matters.
Each page names its reference.

### 4.1 Library (`/`)

Reference: Lidarr artist index (`.ref_lidarr/frontend/src/Artist/Index/ArtistIndex.tsx:60-73`
view modes, `224-302` toolbar, `342-346` jump bar); current
`app/src/pages/Library.tsx` tabs and `pages/library/LibraryToolbar.tsx`.

```
Library                                                        
[Artists] [Albums] [Tracks] [Videos]                         
Toolbar: [Filter…] [Root: All▾ Stereo Spatial Video] [Status: All▾ Followed  In library]  
         [Sort: Name▾] [Grid|Table] [Select]                     [⋯ Refresh all · Scan disk]
┌────┐┌────┐┌────┐┌────┐┌────┐┌────┐                                           A
│img ││img ││img ││img ││img ││img │   poster grid (virtualized)                B
│Name││Name││    ││    ││    ││    │   badge row: ● followed / ○ in library    C
│12/14 ◐ Atmos 3│ …                    progress: owned/monitored, Atmos count   …
└────┘└────┘└────┘└────┘└────┘└────┘                                           Z
Selection bar (sticky, when selecting): Follow · Unfollow · Download missing · Rename… · Retag… · Delete
```

Ordering: alphabetical by sort name by default; jump bar on the right. "Status" filter
separates followed from second-order artists (§3.2). Table view uses Fluent `DataGrid`.
The custom `components/DataGrid/DataGrid.tsx` (688 LOC) goes (code review §3.7).

### 4.2 Artist page (`/artist/:id`)

References: Lidarr `.ref_lidarr/frontend/src/Artist/Details/ArtistDetails.js:264-356`
(toolbar), `359-594` (header), `621-640` (one section per album type); Aurral
`.ref_aurral/frontend/src/pages/ArtistDetails/ArtistDetailsPage.tsx:420-558` (Hero,
ActionBar, PreviewTracks, …, ReleaseGroups, AppearsOn, …, Videos, Similar); our order
`artist-query-service.ts:1414-1440`.

```
╔════════════════════════════════ UltraBlur backdrop from artist art ══════════════════╗
║ [portrait]  Bastille                                   ● Followed ▾  (or [+ Follow])  ║
║             Group · GB · 2010–                         Stereo 42/45 · Atmos 6 · Vid 12 ║
║             short bio … more                                                          ║
╚══════════════════════════════════════════════════════════════════════════════════════╝
Toolbar: Refresh · Scan · Download missing · Rename… · Retag… · ⋯ (Edit, Delete)
(second-order only) MessageBar: "In your library for 3 tracks. Not followed: new releases are not added. [Follow]"
Popular tracks (5)          ▶ 1 Pompeii … [owned ✓]  ▶ 2 Happier … [+]
Albums        (date ↓)      ┌──┐┌──┐┌──┐┌──┐  card: cover, title, year, ✓/◐/+ , Atmos chip
EPs                         …
Singles                     … (collapsed after 2 rows; "Show all 37")
Live · Compilations · Soundtracks · Remixes · DJ mixes · Mixtapes · Demos · Broadcasts · Other
                            (each collapsed when empty or when not covered by the artist's policy)
Appears on                  …
Videos                      ┌────┐┌────┐
Similar artists  (D)        chips with [+ Follow]   (never auto-followed)
```

Rules:
- One layout for all three artist states. Only the hero action and the message bar change.
  A second-order or catalogue artist shows the **full discography** with `+` per album and
  per track (decisions §10).
- "Popular tracks" is today's provider `ArtistTopTracks`
  (`artist-query-service.ts:1414-1420`) until ListenBrainz popularity replaces it
  (decisions §8; slice S27).
- Sections are sorted by release date, newest first. *Observation:* today only some
  buckets get an explicit date sort at build time (`artist-query-service.ts:1423-1424, 1427-1433`
  sort EPs, Singles, Soundtracks through Other; Albums, Live, Compilations and Appears On are pushed
  without one at `:1422, 1425, 1426, 1434`). Whether those are already sorted upstream is
  not traced (*assumption*). Slice S21 makes one rule.
- The data loads in one parallel request set, not the current waterfall
  (`useArtistPage.ts:46,63,76`).

### 4.3 Album page (`/album/:id`)

References: Lidarr `.ref_lidarr/frontend/src/Album/Details/AlbumDetails.js:256-306`
(toolbar), `322-335` (header), `584-586` (one table per medium); release choice lives in
the edit modal (`.ref_lidarr/frontend/src/Album/Edit/EditAlbumModalContent.js:99-104`).
Aurral previews an edition inline with `?edition=` and "Use this edition"
(`.ref_aurral/frontend/src/pages/album/useAlbumEditions.tsx:32-80`). Picard-style edition
labels (UX comparison §2.3). Ours: `app/src/pages/AlbumPage.tsx:1711-2012`.

```
╔══════════════ UltraBlur from cover ═══════════════════════════════════════════════════╗
║ [cover]  Bad Blood                                     [Download ▾ Stereo | Spatial]   ║
║          Bastille · Album · 2013 · 12 tracks · 43 min   ● Monitored (user) 🔒           ║
╚════════════════════════════════════════════════════════════════════════════════════════╝
Toolbar: Search · Rename… · Retag… · Manage editions · ⋯ (Delete files)
Edition bar: [Stereo] [Spatial]    Edition: [Bad Blood (2013) · 1 CD · 12 tr · GB · Digital ▾]
             (previewing another) MessageBar: "Previewing The Extended Cut. [Use this edition] [Cancel]"
Disc 1 ─────────────────────────────────────────────────────────────────────────────────
 #  ▶  Title                 Duration  Quality        File    Provider
 1  ▶  Pompeii               3:34      FLAC 24/48 ✓   ✓       TIDAL
 2  ▶  Things We Lost…       4:01      —              missing  available: TIDAL, Deezer
Videos (2)
Files & details (collapsed): paths, sizes, tags diff, acquisition plan
```

Ordering: tracks by medium and position. "Manage editions" opens an `OverlayDrawer` for
multi-edition curation and plan overrides; today's 684-LOC dialog shrinks into it.
Default edition mode stays compact `standard` (decisions §7).

### 4.4 Search (header popover and `/search?q=`)

References: Aurral `.ref_aurral/frontend/src/components/GlobalSearch.tsx:117-128` (parallel
library and catalogue queries), `417-436` (in-library check or inline add); Lidarr
`.ref_lidarr/frontend/src/Search/AddNewItem.js:144-157`.

```
[ bastille                                   ]
 In your library     ● Bastille                     → open
 Catalogue           Bastille (UK band)       [+]   [⋯ options]
                     Bastille (FR, 1980s)     [+]
 Albums              Bad Blood — Bastille     [+]
 Tracks              Pompeii — Bastille   ▶   [+]
 See all results →
```

`+` = follow with defaults (decisions §6). `⋯` opens the add options dialog (libraries,
monitor all/new/none, edition mode, search now). MBIDs can be pasted.

### 4.5 Unmapped files (`/unmapped`)

References: Lidarr `UnmappedFilesTable.js:193-241` and the interactive import modal;
Picard match tiers and tag diff (UX comparison §2.5).

```
Unmapped files (128)     [Scan] [Auto-match selected] [Fingerprint selected] [Ignore] [Delete]
Folder / cluster                      Best match                         Score   Tracks
▸ /downloads/x/Bastille - Bad Blood   Bad Blood (2013, 12 tr)            ●●●●○   12/12
▸ /music/unknown/…                    —                                  ○○○○○   0/7
(click) → OverlayDrawer: per-row Artist/Album/Edition/Track pickers, live re-score, Tag | Original | New
```

### 4.6 Wanted (`/wanted/missing`, `/wanted/upgrades`)

References: Lidarr `.ref_lidarr/frontend/src/Wanted/Missing/Missing.js:159-186` and
`CutoffUnmet/CutoffUnmet.js:149,166`; Aurral puts Missing and "Cutoff unmet" under Activity
(`.ref_aurral/frontend/src/navigation/activityNavConfig.ts:1-12`). We follow Lidarr.

```
[Missing] [Upgrades]   Root: [All▾]  Availability: [All▾ Available Unavailable]   [Download selected] [Download all…]
Artist      Album / Track          Root     Released    Why missing
Bastille    Give Me The Future     Atmos    2022-02     available on TIDAL — waiting in queue
Bakermat    Ultimatum              Stereo   2024-05     not available on any connected provider
```

The "Why missing" column is the main new value: it shows N1 and N6.

### 4.7 Activity (`/activity/queue`, `/activity/history`)

References: Tidarr stage clarity (`.ref_tidarr/app/src/components/Processing/ProcessingItem.tsx`,
`.ref_tidarr/app/src/pages/Processing.tsx`); Lidarr `.ref_lidarr/frontend/src/Activity/Queue/Queue.js:194-211`;
ours `pages/dashboard/QueueTab.tsx`.

```
Queue (5)   [Pause ⏸] [Retry failed] [Clear finished] [Filter…]
MessageBar (warning): "Deezer rate-limited — retrying in 2:10 [Retry now]"
Item                         Provider  Stage                          Progress
Bad Blood — Bastille         TIDAL     Downloading 7/12               ━━━━━━──── 58%
Ultimatum — Bakermat         Deezer    Tagging / importing            ━━━━━━━━━─
Pompeii (Atmos) — Bastille   Apple     Error: decryptor stuck  [Retry download] [Log]
```

History is a table of finished items with result, quality, provider and file path.

### 4.8 Discover (`/discover`, when enabled)

References: Aurral section order `.ref_aurral/lib/discoverLayout.ts:1-11` (recentlyAdded,
madeForYou, playlists, recommendedShows, recentReleases, news, recommended, globalTop,
genreSections). We keep only open-data sections (decisions §9).

```
Discover
Fresh releases            [Followed artists | Everyone]   cards with [+]
Popular now               ListenBrainz sitewide top recordings / release groups, [▶] [+]
Popular in genre          [Electronic▾]  top artists/recordings, [+]
Lists you can follow      ListenBrainz charts, genre lists, Discover-style playlists, [Follow]
Similar to your library   artist chips, [+ Follow]  (never automatic)
```

### 4.9 Lists (`/lists`, Lists phase)

References: Aurral `PlaylistImportModal.tsx:38-45, 649-660`; Tidarr watch list
(`.ref_tidarr/app/src/components/Processing/WatchList.tsx`).

```
Lists   [+ Follow a list]
Name                  Source         Tracks  Owned  Missing  Sync      Auto-download   .m3u8
Weekly Exploration    ListenBrainz   50      31     19       24 h ✓    on              ✓
Top 100 Electronic    ListenBrainz   100     12     88       weekly    off             ✓
(click) → list page: track table with owned / queued / missing / not found, [Download missing]
```

### 4.10 Settings (`/settings`)

Reference: our scroll-spy sections (`SettingsPage.tsx:71-82`); Aurral settings search
(`.ref_aurral/frontend/src/pages/Settings/settingsSections.ts`, UX comparison §2.9); Lidarr
settings tree (`PageSidebar.js:84-133`).

```
[Search settings…]
Media management · Metadata · Metadata source · Audio · Music videos · Filters · Monitoring ·
Providers (priority, auth dialogs, per-provider concurrency, status) · Media servers ·
Discover (on/off, sources) · Lists defaults (follow artist vs only tracks) · Appearance · About
```

### 4.11 System (`/system/status`, `/system/tasks`)

References: Lidarr `.ref_lidarr/frontend/src/System/Status/Status.js:20-24` (Health, Disk
space, About) and `System/Tasks/Tasks.js:12-13` (Scheduled, Queued); ours
`app/src/pages/StatusPage.tsx`.

```
Status: Health (MessageBars) · Disk space per root (Stereo/Spatial/Video) · Providers & tools ·
        Unmatched artists · Library stats · Write-lock stats (#217) · About
Tasks:  Scheduled: name · interval · last run · duration · next run · [Run now]
        Queued / running: command · trigger · started · progress · [Cancel]
```

### 4.12 Player bar and Now Playing

References: Aurral `.ref_aurral/frontend/src/contexts/AudioQueueProvider.tsx:307` (provider),
`components/GlobalPlayerBar.tsx` (bar, shortcuts); ours `components/ui/AudioPlayer.tsx`,
`hooks/useTrackPlayback.ts`, `ultrablur/*`.

```
Bar:  [art] Title — Artist  ⏮ ▶ ⏭  ━━━━○────  1:23/3:45  [Preview] [+]  🔊  ☰
Now Playing (OverlayDrawer, UltraBlur background): large art, title, scrubber, Up next (queue)
```

Client-only queue in `localStorage`, Media Session API, keyboard shortcuts. No server queue
(Aurral deep dive §d.3).

---

## 5. Surface plane

- **Pure Fluent UI v9** (`@fluentui/react-components`), Griffel `makeStyles`, Fluent
  tokens only. No other UI library.
- **UltraBlur stays** (decisions §2). It is the Plex/Plexamp signature. It is used on the
  artist, album and video heroes and the Now Playing drawer. *Proposal:* the page body uses
  neutral Fluent surfaces (`colorNeutralBackground1..3`) so text contrast is predictable.
  The scattered glass styles (code review §3.7: 25 importers, 31 `backdropFilter`) shrink
  to the UltraBlur components. Whether the shell background also takes a faint UltraBlur
  tint from the current track is a PO taste call.
- **Plex/Plexamp feel:** poster-first grids, large hero art, few borders, generous spacing,
  calm typography (`Title1` hero, `Title2` sections), quiet badges (`Badge`, `Tag`) for
  owned/missing/Atmos. Motion is limited to Fluent defaults.
- **Status colour language**, used everywhere: owned = success, monitored and missing =
  warning, unavailable = subtle danger, not monitored = neutral, Atmos = brand accent.
- **Loading:** Fluent `Skeleton` primitives replace the 1,369-LOC `LoadingSkeletons.tsx`
  (code review §3.7). Pages paint from cache first, then update from SSE.
- **Accessibility:** a contrast scrim over UltraBlur, keyboard reach for every action,
  visible focus, and `aria-live` for progress.

---

## 6. Why the reference apps do not lock up (the comparison Robert asked for)

| Concern | Discogenius today | Lidarr | Aurral |
|---|---|---|---|
| Runtime | Node, **synchronous** better-sqlite3 on one event loop, plus 5 `worker_threads` | .NET threads; a blocked DB call blocks one thread, not the web server | Node + better-sqlite3 (our stack), with workers as separate processes |
| Waiting for the writer | HTTP thread: `busy_timeout = 0` and fail fast (`api/src/database.ts:121`; `database/sqlite-write-mutex.ts:455-456`). Workers: `Atomics.wait` up to 15 s (`sqlite-write-mutex.ts:367-388, 458`) | SQLite waits itself: `BusyTimeout = 1000`, WAL (`.ref_lidarr/src/NzbDrone.Core/Datastore/ConnectionStringFactory.cs:57-68`) | `busy_timeout = 5000`, every transaction `IMMEDIATE` (`.ref_aurral/backend/config/db-sqlite.ts:35, 47-50`) |
| App-level lock | Shared-memory FIFO mutex, async gate, disk admission, folder locks (≈1,550 LOC; code review §1) | None | In-process gate chain plus `job_locks` leases for jobs only (`.ref_aurral/backend/services/jobs/queue.ts:502-548`) |
| Write APIs | 5: `withSqliteWriteGate` 207 calls, `withDbWrite` 69, `withSqliteWriteMutexSync` 9, `runGatedChunkedWrite` 8, `tryShortSqliteWrite` 5 (`rg`, non-test) | Repository methods | `db.transaction` (immediate) |
| Batched writes | Per chunk or per statement; catalogue reconcile takes 1 grant per edition (#217: 326 `servarr:edition-tracks` grants for 2 artists) | `InsertMany` / `UpdateMany` / `SetFields` in one transaction (`.ref_lidarr/src/NzbDrone.Core/Datastore/BasicRepository.cs:223-242, 261-274, 366-380`) | Scan parses 25 files concurrently, then writes them in one transaction (`.ref_aurral/backend/services/libraryFileScanner.ts:91, 827-870`) |
| Write only what changed | Artist content-hash skip (`api/src/services/metadata/servarr-metadata.ts:690-693`); the rest of the pipeline always runs | Children diffed into up-to-date / added / updated / deleted (`.ref_lidarr/src/NzbDrone.Core/Music/Services/RefreshEntityServiceBase.cs:220-290`); only changed artists refresh (`RefreshArtistService.cs:415-447`); rescan skipped when nothing changed (`:292-334`) | Catalogue JSON is not normalised; only owned/monitored rows are written (`libraryManager.ts:684-759`) |
| Reads on browse | Catalogue rows written on read (fixed on #213) | No unmonitored artist page | Zero DB writes (`.ref_aurral/backend/routes/artists/handlers/details.ts:46-86`) |
| Catalogue response cache | None: every fetch goes to the network (`servarr-metadata.ts:386-400`); #213 adds an in-memory artist cache (100 entries, 10 min) | Server-side (SkyHook) | L1 hot cache 60 s / 50 entries (FIFO, not LRU) plus a gzipped SQLite cache with fresh/stale windows, stale-while-revalidate, 24 h 404 cache (`.ref_aurral/backend/services/providers/metadataProvider.ts:194-217, 364-383, 416-448, 574-606`; `db/helpers/cache.ts:120-135, 309-311`) |
| Single-flight | None for catalogue fetches (#213 adds it for artists) | Command dedupe | `runSharedInflight`, reference-counted abort (`.ref_aurral/backend/services/sharedInflight.ts:19-87`) |
| In-memory read caches | Ad hoc: stats snapshot 10 s (`api/src/services/music/library-stats-query-service.ts:7-38`), cover proxy 24 h (`services/metadata/media-cover-service.ts:58, 958`), tiddl preflight 15 min (`services/providers/tidal/tiddl-backend.ts:204`) | One API, `ICacheManager` / `Cached<T>.Get(key, fn, lifetime)` (`.ref_lidarr/src/NzbDrone.Common/Cache/Cached.cs:35, 83`); all artists 30 s, cleared on add/update/delete (`Music/Services/ArtistService.cs:53, 185`); artist stats cached and evicted by events (`ArtistStats/ArtistStatisticsService.cs:41-98`) | Hot cache plus `library_revision` counter and `PRAGMA data_version` invalidation (`.ref_aurral/backend/config/library-revision.ts:6-52`; `db-sqlite.ts:165-191`) |
| Prepared statements | 1,907 `db.prepare(` call sites, **0** hoisted, no cache; better-sqlite3 compiles on every `prepare` (`node_modules/better-sqlite3/src/objects/statement.cpp:96`) | ORM-cached | Prepared once per helper (`db/helpers/cache.ts:120-135`) |
| Job dedupe and coalescing | Command exclusivity flags | Equal commands are returned instead of queued (`.ref_lidarr/src/NzbDrone.Core/Messaging/Commands/CommandQueueManager.cs:70, 114`) | Partial unique `(queue, dedupe_key)` (`.ref_aurral/backend/config/job-queue-migration.ts:31-32`); `mergeInto` (`queue.ts:301-310`) |
| Idle wake-ups | 250 ms poll (`api/src/services/commands/command-executor.ts:27, 327-331`) | Blocking take (`CommandQueue.cs:109-126`); scheduler every 30 s (`Jobs/Scheduler.cs:57`) | Demand timer at the next due time (`queue.ts:436-448`) |
| UI push | Window event bus (`dispatchActivityRefresh` 74 refs, `dispatchLibraryUpdated` 60, `dispatchMonitorStateChanged` 21) + SSE + 20 `refetchInterval` polls | SignalR resource-change messages per entity (`.ref_lidarr/src/Lidarr.Http/REST/RestControllerWithSignalR.cs:66-84`) | WebSocket relayed from workers |

**Corrections to earlier docs.**
- The Aurral deep dive (§a.1) and the UX comparison (§4.2) describe
  `metadata_request_state` leases as live. Aurral drops that table at
  `.ref_aurral/backend/config/migrations.ts:448-456`. The live lease is `job_locks`
  (`.ref_aurral/backend/services/releaseMetadataLease.ts:10-53`).
- Aurral's hot cache evicts FIFO, not LRU (`.ref_aurral/backend/services/apiClients/simpleCache.ts:35-77`).
- The code review's top scan hot path (per-file `DELETE FROM UnmappedFiles`) was already
  batched by #203 (`api/src/services/mediafiles/library-scan.ts:1316-1321, 1335-1341`).

---

## 7. Why Discogenius has lock-ups, slow reads and writes, and too little caching

### 7.1 Lock-ups: one writer, shared by threads that cannot wait

1. **One process-wide writer.** Every mutating statement passes through
   `withSqliteWriteMutexSync`, because the `db` proxy wraps `run`, and `get`/`all` on
   non-readonly statements (`api/src/database.ts:217-247`). Transactions do the same
   (`:248-276`). The lock is shared by the HTTP thread, 3 command workers, the download
   worker and the WAL worker (5 `new Worker` sites: `services/commands/worker/command-worker-pool.ts:297`,
   `services/download/download-processor.ts:4000`, `services/download/download-queue-query-service.ts:1149`,
   `services/music/library-stats-query-service.ts:48`, `services/database/wal-maintenance.ts:67`).
2. **The HTTP thread cannot wait, so it fails.** On the main thread a synchronous write
   uses `tryAcquire`. If the lock is busy it throws `SQLITE_BUSY` at once
   (`sqlite-write-mutex.ts:452-457`), and SQLite's own timeout is 0 there
   (`database.ts:119-121`). That is the right choice on a single event loop (a 1 s wait
   would freeze every request). But it means any route, scheduler tick or SSE handler that
   writes synchronously while a worker is mid-transaction fails. Correctness depends on
   every caller choosing the async gate. The defensive spread shows it: 35 `SQLITE_BUSY` /
   "database is locked" references in 17 non-test files, and retry helpers that sleep the
   thread (`database.ts:85-100`).
3. **Workers hold the writer for a whole unit of work.** Measured holds: 63 s for one
   chunked write before the gate became per chunk (`database.ts:396-400`), and 57 s in
   witness replay (commit `90eda674`). After those fixes, #217's cold intake of two small
   artists still shows the largest hold growing with discography size
   (`servarr:artist-albums`: one transaction for every album row of the artist, max 29 ms
   on Bastille). *Assumption:* on a large artist (300+ release groups) this is hundreds of
   ms; the LAN baseline (S1) must measure it.
4. **Three lock layers to order.** Folder lock, then HDD permit, then the write gate
   (`database.ts:438-441`), plus `disk-admission.ts` (784 LOC). Each layer was a fix for a
   real collision, but together they make "who waits for whom" hard to reason about.
5. **Async work inside the gate holds the lock across awaits.** `withSqliteWriteMutexAsync`
   awaits a returned promise before it releases (`sqlite-write-mutex.ts:471-483`). One
   caller passes an async callback today (`services/commands/runtime-maintenance.ts:404`).
   The type should make this impossible.
6. **Busy-retry sleeps block a thread.** `retrySqliteBusySync` uses `Atomics.wait` for up to
   1,575 ms in total (`database.ts:85-100`).

The root cause is structural. A synchronous driver on one event loop cannot use SQLite's
own busy wait on the HTTP thread, as Lidarr does. So it must either make writes so short
and so rare that contention does not matter (Aurral), or move all writing off the HTTP
thread. Discogenius did neither completely. It built an admission layer and then fixed
long holds one at a time.

### 7.2 Inefficient reads

1. **Full scans on hot paths.** #217's EXPLAIN-plan test lists six:
   - `TrackFiles`, read 3 times per artist scan (no `artist_metadata_id` index);
   - the `LibraryAlbums` CTE in artist statistics;
   - `ArtistMetadata` through `CAST(id AS TEXT) IN`;
   - `LibraryEditions` / `SelectedAcquisitionPlans` with `(? IS NULL OR …)` in download-missing;
   - `commands` counted in full by queue `getStats`;
   - FK child checks in refresh (compiled, not run today).
2. **Slow reads were moved to threads instead of being fixed.** Library stats and the queue
   page each got their own read worker (`library-stats-query-service.ts:38-48`,
   `download-queue-query-service.ts:1135-1160`). That keeps HTTP responsive, but the read
   still costs the same, and every worker adds lock fabric.
3. **Statement compilation on every call.** 1,907 `db.prepare(` call sites, none hoisted,
   no cache. better-sqlite3 calls `sqlite3_prepare_v3` on every `prepare`
   (`statement.cpp:96`), and the proxy allocates three wrapper closures each time
   (`database.ts:221-242`). **Measured** for this document: 20,000 iterations each on the
   active schema (empty tables, so only compile cost differs), through the real `db` proxy.
   A one-table lookup costs 8.6 µs prepared per call against 2.7 µs reused. A 4-table join
   with `GROUP BY` costs 32.2 µs against 3.2 µs. This is not the lock-up cause, but it
   multiplies inside per-file and per-track loops: 10,000 files × 3 statements × 30 µs is
   about 0.9 s of pure compile time on one thread. Script: `/tmp/dgbench/prep.ts` (not
   committed). It calls `openActiveSchemaDb()` and times `db.prepare(sql).all()` against a
   hoisted statement.
4. **Waterfalls on the client.** The artist page waits for the summary before it asks for
   albums, tracks and videos (`useArtistPage.ts:46, 63, 76`).

### 7.3 Inefficient writes

1. **Work scales with size, not change.**
   - Artist statistics are recomputed 5 times per `monitoring-intake` refresh
     (`api/src/services/music/artist-pipeline-service.ts:85, 164, 224, 258, 292`).
   - When the metadata is fresh, the pipeline still runs matching, scan, sidecar backfill,
     curation and download queueing (code review §3.2).
   - Lidarr skips all of that (`RefreshArtistService.cs:292-334`).
2. **Per-edition grants.** Catalogue reconcile takes one write grant per edition's track
   chunk (#217: 326 grants, 521 ms total for 2 artists). Lidarr writes children in one
   `InsertMany` / `UpdateMany` (`RefreshArtistService.cs:265-268`, `:189, 195`).
   *Assumption:* on a warm refresh most of these rows are unchanged; whether unchanged
   editions are skipped is not traced below the artist hash.
3. **Triggers on every insert.**
   - 16 triggers in `api/src/database/schema/catalog.ts` and 15 in `schema/search.ts`.
   - Twelve of them back-fill an integer FK from an MBID on every insert (code review §3.1).
   - FTS maintenance is per row.
   Aurral keeps one external-content FTS table, rebuilt in batches (UX comparison §7).
4. **Serial, multi-open scan.** A new file is opened 2–4 times and probed up to 3 times
   (code review §3.3). Lidarr filters unchanged files before reading tags
   (`.ref_lidarr/src/NzbDrone.Core/MediaFiles/TrackImport/ImportDecisionMaker.cs:83, 115`)
   and writes once (`MediaFiles/DiskScanService.cs:186, 212, 239`).
5. **Duplicate download passes.** A monitoring cycle queues downloads per artist and again
   in a global pass (code review §3.2c; *assumption:* dedupe may already hide the
   duplicates).

### 7.4 Too little caching

- There is no common cache primitive, so each service grew its own (three different TTL
  caches cited in §6), and others have none.
- The catalogue client goes to the network for every call (`servarr-metadata.ts:386-400`).
  There is no stale-while-revalidate, no 404 cache and no foreground/background split. A
  user click can queue behind a scheduled refresh's requests in the same limiter
  (`requestLimit`, `:391`).
- Hot reference data (libraries, profiles, config, provider priorities) is re-read from
  SQLite per use. *Assumption:* the call frequency was not profiled; `READ_PROFILE_MS`
  (`database.ts:153-169`) can measure it.
- Invalidation has no domain events to hang on. The server has 16 `AppEvent` types
  (`api/src/services/commands/app-events.ts:11`), but they drive SSE, not caches. The
  client duplicates them with a window event bus.

### 7.5 Too many live-update paths (frontend)

A window event bus with 155 dispatch references, a module-level optimistic monitor map,
two SSE streams and 20 `refetchInterval` polls (counts from `rg` over `app/src`, non-test).
Each page reacts in its own way, so state goes stale in some places and is re-fetched
three times in others. For example, `useArtistPage` does not listen to `artist.curated`
(UX comparison §4.1).

---

## 8. Design principles for the target

1. **Avoid the write.** Do not write on read. Do not normalise what you only browse (cache
   it). Do not recompute what did not change.
2. **Fetch → compute → write.** Network and file I/O happen outside any lock. Diffs are
   computed in memory. The write is one short, bounded transaction per chunk.
3. **One write path with a budget.** One async API with a synchronous callback. Each label
   has a measured hold budget.
4. **Reads from read models.** Hot reads come from in-memory caches or precomputed rows,
   invalidated by domain events. Heavy reads use indexes, not threads.
5. **One event stream.** Domain events drive cache invalidation on the server, and an SSE
   message that invalidates TanStack Query keys on the client.
6. **Work scales with change.** Each pipeline step declares its input. If the input did not
   change, the step does not run.
7. **Lean first, gate the big rewrite.** Each larger rewrite has a measured trigger.

---

## 9. Target data-access and job architecture

```mermaid
flowchart LR
  subgraph HTTP[HTTP thread]
    R[thin routes] --> RM[read models / caches]
    R -->|enqueue| CQ[(commands)]
    R -->|short user write| W
  end
  subgraph Workers[command workers ×3 + download worker]
    H[handlers] -->|fetch| CC[catalogue cache L1/L2 + single-flight]
    H -->|fetch/stream| P[provider adapters]
    H -->|diff in memory| W
  end
  W[write: label, sync fn, budget] --> DB[(SQLite WAL)]
  W --> E[domain events]
  E --> RM
  E --> SSE[one SSE stream] --> UI[TanStack Query invalidate]
  RM --> DB
  CC --> MB[(MusicBrainz / Servarr)]
```

### 9.1 One write path

- **Lean option (do first).** Keep the shared-memory FIFO mutex as the mechanism. It
  measures 0.92 ms average hold over 1,175 grants in #217, so the mechanism is not the
  problem; how it is used is. Replace the five APIs with two:
  - `write(label, () => T)`: async from the caller's side. The callback is synchronous,
    and the type rejects a `Promise` return. It runs as one `IMMEDIATE` transaction.
  - `writeChunks(label, items, perItem, size)`: one grant per chunk, yielding between
    chunks.
  Delete `withDbWrite`, the public use of `withSqliteWriteMutexSync`, `tryShortSqliteWrite`,
  `retrySqliteBusySync`/`Async`, and the dynamic `import()` on every gate call
  (`database.ts:436`). On the HTTP thread, the proxy's auto-wrap becomes an assertion: a
  synchronous write outside `write()` is a bug, caught by a test, not a runtime
  `SQLITE_BUSY`.
- **Hold budget.** A health check warns when any label's max hold is over 250 ms, using the
  #217 per-label stats. Slices that touch a writer show before/after numbers for its label.
- **Statement cache.** Memoise `prepare(sql)` per SQL string in the `db` proxy, so 1,907
  call sites gain without being edited. Risk: a cached statement that is still being
  iterated with `.iterate()` is "busy" if re-entered. Cache only statements used through
  `run`/`get`/`all`, and keep `iterate` uncached. Measurement: the §7.2 benchmark, plus
  scan and refresh phase timings.
- **Later option (decision gate G1, slice S30).** A dedicated writer thread that receives
  write batches as messages. Take it only if, after S6–S12, the LAN baseline still shows
  label max holds over the budget or HTTP p95 over target during scan and refresh. Before
  it, decide the five worker sites (code review §5).

### 9.2 Read models and in-memory caches

1. **One cache primitive**, `cached(key, ttlMs, loader)`, with single-flight, a generation
   counter and event invalidation. It generalises what `LibraryStatsQueryService` already
   does (TTL, `pending`, `generation`: `library-stats-query-service.ts:7-38`), and mirrors
   Lidarr's `Cached<T>.Get(key, fn, lifetime)` (`Cached.cs:35, 83`).
2. **Hot reference data** (libraries, quality and metadata profiles, config, provider
   manifests and priorities) is held in memory and cleared on its change event (Lidarr
   `ArtistService.cs:53, 185`).
3. **Persisted read models stay**, and are written once per change.
   - `ArtistStatistics` is the library grid's read model. It is recomputed once per dirty
     artist at the end of a command, from a dirty set (Lidarr `ArtistStatisticsService.cs:41-98`).
   - The library stats snapshot keeps its stale-while-revalidate behaviour.
4. **Fix the reads, then fold the read workers back.** After the six full scans are fixed,
   re-measure library stats and the queue page on the main thread. If p95 is under target,
   delete those two read workers (`library-stats-query-service.ts:48`,
   `download-queue-query-service.ts:1149`) and their lock plumbing. If not, keep them.
5. **Client:** one parallel request set per page; data painted from the query cache first.

### 9.3 Catalogue cache (MusicBrainz / Servarr)

- **Lean:** #213's in-memory artist cache (100 entries, 10 min, single-flight;
  `#213: api/src/services/catalog/catalog-artist-cache.ts:7-59`), extended to release-group
  detail.
- **Then (S12), only if the measurement shows it is needed:** an L2 SQLite response cache
  with fresh and stale windows, stale-while-revalidate, a 404 cache, and a foreground
  limiter separate from the background one (Aurral `metadataProvider.ts:267-280, 364-383,
  494-501, 574-606`). Trigger: catalogue fetch time on a warm refresh (`metadataRefreshMs`
  is 98.5% of refresh time in #217) or browse latency after a restart. This adds a cache
  table, which is allowed; it is not a shadow authority. Normalised catalogue tables stay
  canonical for library artists.

### 9.4 Writes that remain: batch and diff

- Catalogue reconcile diffs children in memory (Lidarr `RefreshEntityServiceBase.cs:220-290`)
  and writes added, updated and deleted rows in chunks. Unchanged editions are not touched.
- `ArtistStatistics`: once per pipeline run.
- MBID→FK back-fill triggers: writers set the FK directly, then the triggers go (code
  review §3.1).
- FTS: *measure first.* If FTS triggers show up in refresh hold times, rebuild per artist
  after reconcile instead of per row.
- Scan: walk → filter unchanged by size and mtime → bounded-parallel probe (one open per
  file) → batched writes (Aurral `libraryFileScanner.ts:827-870`; Lidarr
  `DiskScanService.cs:186-239`).

### 9.5 Jobs and queue

- **Keep:** the `commands` table, leases, heartbeats, file journals, 3 command threads and
  exclusivity flags. This is Lidarr's shape (`CommandExecutor.cs:14`;
  `CommandQueue.cs:147-205`) with stronger crash recovery.
- **Delete:** the dead commands and the executor wrapper layer (code review D1–D4).
- **Rewrite:**
  - Collapse `BulkRefreshArtist` → `RefreshMetadata` → N×`RefreshArtist` into one
    `RefreshArtist` that takes an optional id list.
  - Apply the refresh skip matrix (Lidarr `RefreshArtistService.cs:292-334`):

    | Trigger and change | What runs |
    |---|---|
    | New artist | Scan |
    | Automatic, nothing changed | No scan, no backfill, no curation |
    | Manual, nothing changed | Scan known files only |
    | Provider offers changed | Curation, driven by an explicit `offersChanged` flag |

  - One terminal download pass per monitoring cycle.
  - Command dedupe by equal body (Lidarr `CommandQueueManager.cs:70, 114`).
  - Wake the executor on enqueue, with a timer to the next due task, instead of the 250 ms
    poll (Aurral `queue.ts:436-448`).
- **Visible:** provider token refresh, the Deezer ARL probe and the Apple hold probe become
  scheduled tasks shown in System → Tasks (code review §3.2).

### 9.6 Provider layer and MusicBrainz → provider mapping

- **Keep:** the adapter contract (`docs/STREAMING_PROVIDER_PLUGIN_CONTRACT.md`), direct CLI
  spawns (`tiddl` etc.), the four authorities, typed match tables, the matcher, replay and
  mono-provider plans.
- **Close the contract leak:** capability hooks (`prepareForDownload`,
  `classifyDownloadError`, `concurrencyLimit`) replace 35 provider-id branches in 17 core
  files (code review §3.5). The claim loop uses `concurrencyLimit` instead of the
  hard-coded one job per provider.
- **Add (Aurral, small):**
  - an active provider test endpoint;
  - provider failure backoff (Lidarr `DownloadClientStatusService`);
  - Deezer and Amazon URL relations;
  - `sped up` / `slowed` / `nightcore` / `8d` vetoes;
  - a guard that strips names before variant scans;
  - a negative cache for unmatched provider artists, with a 30-day / 12-hour asymmetric TTL
    (`.ref_aurral/backend/services/artistMatch.ts:13-14, 77-107`).
  (Aurral deep dive §c.3.)
- **Match only what the library needs.**
  - Full provider matching runs for followed artists.
  - For a second-order artist or a track-only want, resolve just that release or recording
    on demand, never the whole discography. This keeps list follows from fanning out into
    full provider crawls.
- `tiddl` writes its config and token files only when they change (code review §3.5).

### 9.7 Live updates

- Server: a domain event (the existing `AppEvent`, extended per entity) is emitted after the
  write commits. Caches subscribe. One SSE stream forwards `{entity, id, kind}`.
- Client: one hook maps events to `queryClient.invalidateQueries` /
  `setQueryData`. Delete `utils/appEvents.ts`, the second SSE stream and the
  `refetchInterval` polls. Poll only while SSE is disconnected (code review §3.7).
  Reference: Lidarr's per-resource SignalR messages (`RestControllerWithSignalR.cs:66-84`).

---

## 10. Module disposition (remove / rewrite / keep, lean option first)

"Data" means rows. Per decisions §4 nothing is dropped only because it is unused. The two
removals of persisted structures below are a derived projection with zero readers, and
test-only code. Both are justified.

| Module | Remove | Rewrite | Keep |
|---|---|---|---|
| `database.ts` write APIs | `withDbWrite`, `tryShortSqliteWrite`, `retrySqliteBusy*`, per-call dynamic import, `runChunkedWrite`/`batchRun` (dead, D11) | `write()` + `writeChunks()`; statement cache in the proxy | WAL pragmas, proxy guard, write/read profilers |
| `sqlite-write-mutex.ts`, `disk-admission.ts`, `sqlite-write-lock.ts` | Nothing until the API collapse lands | Shrink to what `write()` needs (lean); writer thread only at gate G1 | FIFO admission and per-label stats (#217) |
| Migration ladder (`migrate*`, `ensure*` at boot) | All of it (D5); code, not data. Dev DBs reset, per policy | Fold columns and indexes into `create*Schema()` | — |
| `domain-baseline.ts` | Delete (D6; test-only, never created at runtime) | Move 8 suites to `active-schema-fixture.ts` | — |
| `AlbumLibraryIndex` + projection state | Delete (D7). It is a **derived** projection: every reference is a write, there are no readers, and it can be rebuilt from `LibraryAlbums`/`TrackFiles`, so no source data is lost | — | — |
| Catalogue tables | — | Diff writes; FK set directly, then remove the 12 back-fill triggers | All catalogue tables and columns |
| FTS (3 tables) | — | Batch rebuild per artist *if measured hot* | All three until measured |
| `commands/` | D1–D4 (dead commands, executor wrappers, scheduler dead code) | One `RefreshArtist`; skip matrix; dedupe; wake-on-enqueue | Queue, leases, journals, exclusivity |
| `artist-pipeline-service.ts` | 4 of 5 statistics calls | Skip matrix; one terminal download pass | Phase structure, #217 phase timer |
| `servarr-metadata.ts` / catalogue providers | — | Catalogue cache, foreground/background limiter | Content-hash skip, rate limits |
| Read workers (stats, queue page) | After the scans are fixed and measured, if p95 is under target | — | Command pool, download worker, WAL worker |
| `library-scan.ts` | — | Inner loop: filter, then bounded probe, then batched writes | Root inventory, continuations |
| `identification-service.ts` (+ `munkres-js`, `fast-levenshtein`) | Delete (D8) after a ranking fixture test | Callers move to `lidarr-distance` | `lidarr-distance.ts`, `folder-auto-import-plan.ts` |
| `download-processor.ts` (4,216) | Duplicated fallback code (*assumption*, to diff first) | Split: claim / transfer / completed / failed / tracked (Lidarr seams) | Backend contract |
| Provider adapters | Out-of-adapter provider-id branches | Capability hooks | All adapters, CLIs |
| `organizer.ts`, rename | Second move path | One move primitive with sidecars | Path computation |
| Routes | Dead endpoints (D9); merged status/stats routes | `search.ts` handler into a service | Thin routes |
| `ArtistTopTracks` | Only after ListenBrainz replaces it (decisions §8) | — | Until then |
| Frontend | `LibraryMaintenancePanel`, `ReleaseSwitcher`, D10 modules, `appEvents.ts`, custom `DataGrid`, second SSE, polls | Pages behind the NavDrawer shell, one per slice | Fluent v9, TanStack Query, API client, **UltraBlur** |
| Player | Inline per-row player | Global bar + client queue | `/mediaFile/stream`, signed previews, `useTrackPlayback` |

---

## 11. Roadmap: small, separately reviewable slices

Every slice is one PR, sized for a `medium`-effort agent run (decisions §5). It states what
it deleted, keeps the full `yarn ci` green, and compares failing test names with `main`.
"Measure" names the number that proves the slice; S1 builds the HTTP latency probe the
others reuse. Slices inside a phase can run in parallel unless a dependency is named.

### Phase A: measure and subtract

| # | Slice | Acceptance criteria | Measure |
|---|---|---|---|
| S1 | **Merge #217**, then take a LAN baseline | #217 merged after review. A LAN agent runs one refresh, one full scan and one download for Bastille and Bakermat on the container and records `phaseTimings`, `sqliteWriteLock.byLabel` and `dbstat` top 10 in `docs/HEALTH_DIAGNOSTICS.md`. Add a small script that samples HTTP latency of 3 GET routes every 250 ms while a command runs | The baseline numbers themselves; all later slices compare against them |
| S2 | Delete dead commands (D1–D4) | Commands, handlers, executors and scheduler dead code gone. Registry maps names straight to handlers | LOC removed; failing test names unchanged |
| S3 | Delete the boot migration ladder and `domain-baseline.ts` (D5, D6) | `initDatabase()` runs only `create*Schema()`. 8 suites on the active fixture. `user_version` bumped once | Boot time to "schema initialized" before/after |
| S4 | Delete `AlbumLibraryIndex` (D7), dead endpoints (D9), dead exports and helpers (D11–D13) | `rg` shows no readers before deletion (in the PR body) | LOC removed |
| S5 | Agent workflow (**#211**) | As in #211 | n/a |

### Phase B: fast core (depends on S1)

| # | Slice | Acceptance criteria | Measure |
|---|---|---|---|
| S6 | Fix the six `KNOWN_FULL_SCANS` | Each fix deletes its entry. Indexes: `TrackFiles(artist_metadata_id)`; rewrite of the `CAST`, `(? IS NULL OR …)` and stats CTE; `commands` stats limited to active rows | Entries 6 → 0; per-artist `folderScanMs` and `artistStatsMs` on LAN |
| S7 | Refresh pipeline: statistics once + skip matrix | Test: automatic refresh of an unchanged artist runs no scan, no backfill, no curation, and 1 statistics pass. Manual refresh scans known files only | `phaseTimings` for an unchanged artist: `folderScanMs`, `curationMs`, `sidecarBackfillMs` = 0; statistics grants 5 → 1 |
| S8 | One write API (`write`, `writeChunks`) + HTTP-thread assertion | 5 APIs → 2. A test fails if a route writes synchronously. No async callback inside the gate | `SQLITE_BUSY` count in command history over the LAN run = 0; label max holds |
| S9 | Statement cache in the `db` proxy | `.iterate` stays uncached; tests prove reuse and re-entrancy safety | §7.2 benchmark; scan and refresh `phaseTimings` |
| S10 | Catalogue reconcile writes the diff, in per-artist chunks | Warm refresh with no upstream change writes 0 catalogue rows. Cold intake: grants per artist bounded by chunks, not editions | `servarr:edition-tracks` grants (326 for 2 artists today); `servarr:artist-albums` max hold |
| S11 | **#213** fast search and add (already open) | As #213, plus the one-click `+` defaults from decisions §6 | Search time to first paint; `POST` add response < 100 ms |
| S12 | Catalogue L2 cache + foreground/background limiter (**gated** on S1/S10 numbers) | Stale-while-revalidate, 404 cache, user requests never queue behind background refresh | Warm `metadataRefreshMs`; browse latency after restart |
| S13 | Scan inner loop rewrite | Unchanged files skipped by size and mtime. One open per new file. Bounded-parallel probe. Batched writes | Full scan time and `indexNewFilesMs` on the LAN library; scan label max holds |

### Phase C: shell and pages (S14 first; others after S6–S8 where they read hot data)

| # | Slice | Acceptance criteria | Measure |
|---|---|---|---|
| S14 | **#212** NavDrawer shell, revised | Deletions as in #212. **No placeholder routes**: Wanted, Discover and Lists appear when their pages ship. `/dashboard` redirects | Nav e2e smoke |
| S15 | One live-update channel | One SSE stream of entity events → query invalidation. `appEvents.ts`, the second stream and the polls are gone (poll only while disconnected) | Number of requests per minute on an idle artist page (expect ~0); event-to-paint latency |
| S16 | Activity: Queue and History pages | Dashboard tabs moved; stage pills; rate-limit banner; retry download vs retry import | Queue page p95 |
| S17 | System → Tasks (scheduled + queued/running commands) | `Run now`; token/ARL/Apple probes listed as tasks | n/a |
| S18 | Wanted: Missing and Upgrades | Every monitored edition/track without a file is listed with a reason (queued, unavailable, failed, waiting) | Query plan has no full scan (add to the #217 test) |
| S19 | Unmapped page + one import scorer (D8) | Ranking fixture test first; then callers move to `lidarr-distance`; `identification-service.ts` deleted | Fixture ranking unchanged or better |
| S20 | Settings: provider auth dialogs, Media Servers, settings search | `/auth` only for first-run and OAuth callbacks | n/a |
| S21 | Artist page: one layout for three states, parallel load, one date sort | Followed, second-order and catalogue states as in §4.2. Full discography for all. `artist.curated` refreshes badges | Artist page time to full paint (LAN, Bastille) |
| S22 | Album page: inline edition preview + manage drawer | `?edition=` preview; "Use this edition"; dialog folded into the drawer | n/a |
| S23 | Global player bar + Now Playing | Survives navigation; client queue; Media Session; inline row player deleted | n/a |

### Phase D: second-order artists, downloads, providers

| # | Slice | Acceptance criteria | Measure |
|---|---|---|---|
| S24 | Second-order artist and track-only want (lean model, §3.2) | Tests: (1) adding a track never creates a followed artist; (2) a second-order artist's new release is never monitored; (3) an unavailable track-only want still appears in Wanted. If (3) fails with `DownloadQueue` alone, add `LibraryTracks` (second option) | n/a |
| S25 | Provider capability hooks + per-provider concurrency | 35 branches → 0 outside adapters (`rg` in the PR); claim loop uses `concurrencyLimit`; setting in Settings → Providers | Download throughput with 2 providers in parallel (LAN) |
| S26 | Split `download-processor.ts` along Lidarr's seams | No behaviour change; tests green | File sizes; `providerPrepMs` from #217 timings |
| — | **#201** YouTube Premium upgrade | Fits Phase D after S25 (it touches the upgrader and provider status). Rebase; check it uses capability data rather than a new provider-id branch | As in #201 |

### Phase E: Discover (decisions §9; `discovery.enabled` on by default)

| # | Slice | Acceptance criteria | Measure |
|---|---|---|---|
| S27 | ListenBrainz popular tracks replace provider top tracks | Artist page "Popular tracks" from ListenBrainz by MBID; then `ArtistTopTracks` and its service deleted (decisions §8) | n/a |
| S28 | Discover page: fresh releases, popular now, popular in genre, similar (no snowball) | All via the catalogue cache. A test proves no Discover action writes `LibraryArtists` without an explicit follow | Discover p95 from cache |

### Phase F: Lists (decisions §10, focus 5b)

| # | Slice | Acceptance criteria | Measure |
|---|---|---|---|
| S29 | Followable lists: data model, sync task, auto-download opt-in, `.m3u8` export | Two normalised tables (`Lists`, `ListItems`, as in UX comparison §6.2, not JSON in settings). Adding from a list follows the artist by default; the "only these tracks" setting makes track-only wants. Owned files reused | Sync time for a 100-item list; provider calls per sync (only unmatched items) |
| — | Plex/Jellyfin playlist read (5a) | **Low priority** (decisions §9) | — |

### Gate

| # | Decision | Trigger |
|---|---|---|
| S30 / G1 | Dedicated writer thread, and which of the 5 worker sites stay | After S6–S13 the LAN run still shows label max holds > 250 ms or HTTP p95 > 200 ms during scan or refresh. Otherwise close it as not needed |

### Open PRs: fit with this vision (none merged here)

| PR | Fit | What it needs |
|---|---|---|
| **#211** agent workflow (Phase 0) | Fits (S5) | Unchanged. The PO applies the workflow patch by hand, as its body says |
| **#212** UX slice 1 / NavDrawer | Fits, **needs changes** (S14) | Remove the placeholder routes and nav items for `/wanted/*`, `/discover`, `/playlists` (`#212: app/src/App.tsx:126-192`); show nav items only for pages that exist. Name the Lists route `/lists`, not `/playlists`, if the PO agrees with §3.1. Keep the deletions and the Activity redirect |
| **#213** fast search and add | Fits (S11) | Check that `+` uses the decisions §6 defaults without a dialog. Its catalogue cache is the lean L1 of §9.3 |
| **#217** measurements | Fits (S1); prerequisite for Phase B | Merge after review; the LAN baseline follows |
| **#201** YouTube Premium | Still relevant (Phase D) | Rebase after S25 if possible; otherwise keep as is and let S25 absorb any provider-id branch it adds |

---

## 12. Assumptions and open questions for the PO

Assumptions, each owned by the slice that tests it:
- Hold times on large discographies (S1).
- Whether every intake path respects `policy = 'none'` (S24).
- Whether a `DownloadQueue` track row survives as a durable want (S24).
- Whether unchanged editions are skipped below the artist hash (S10).
- Whether the per-artist and terminal download passes duplicate work (S7).
- Whether hot reference data reads are frequent enough to matter (S9 profiling).
- Whether the download processor's fallback code duplicates `download-offer-fallback.ts` (S26).

Questions:
1. **Tasks placement:** put running and queued commands under System → Tasks (Lidarr), and
   keep Activity for media only? (§3.1)
2. **Route name:** `/lists` (one concept for charts, ListenBrainz playlists and provider
   playlists) instead of `/playlists`? (§3.1, §4.9)
3. **UltraBlur extent:** heroes and Now Playing only, with neutral Fluent surfaces in page
   bodies? Or also a faint shell tint? (§5)
4. **Success targets** in §1.3: accept, or set others?
5. **Gate G1:** agree that the writer thread is decided only by the S1 → S13 numbers?
