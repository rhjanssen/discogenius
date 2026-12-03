# Discogenius UX & Architecture Comparison Across Reference Apps (2026-12)

> **Issue**: #204 (docs-only). Builds on PR #196 (`2026-12-design-review.md`), PR #199 (`2026-12-synthesis.md` + Robert's 2026-12-03 PO corrections), and PR #200 (`2026-12-code-review-claude.md`). Does not repeat their schema counts, backend scan/lock findings, or D1–D13 deletion list.
>
> **Rules applied**: Deletion-first (inventory → remove/merge → design); Dashboard `LibraryMaintenancePanel` buttons are **removed, not moved** (PO correction #1); no DB tables/columns/data dropped merely for being unused today (PO correction #2); Atmos/Spatial and Music-Video roots stay; MusicBrainz is canonical identity and providers are availability only; pure Fluent UI v9 (`@fluentui/react-components` `9.73.0` installed, Griffel `makeStyles`); Lidarr vocabulary (**refresh** = metadata, **scan** = disk); Aurral ideas only, never code.
>
> **Base**: `main` @ `0111ca35` (v2.28.1) and local `.ref_*` checkouts (`.ref_lidarr`, `.ref_aurral`, `.ref_picard`, `.ref_jellyfin`, `.ref_tidarr`, `.ref_tiddl`, `.ref_apple-music-downloader`, `.ref_fluentui`).

---

## 1. Frontend Inventory & Deletion-First Disposition

Today's shell (`app/src/components/Layout.tsx:517-614`) has a sticky glass top bar with `GlobalSearch` and 4 links (**Library**, **Dashboard**, **Settings**, **System**). No `NavDrawer`, no `Drawer`, no `/search`, no `/wanted`, no `/discover`, no `/playlists`.

| Current Page / Module | Route | LOC | Disposition | Rationale & Deletion-First Action |
|---|---|---:|---|---|
| `pages/Library.tsx` + `LibraryArtistsTab` + `LibraryToolbar` + `LibraryFileTools` | `/`, `/library` | 3,251 | **Keep & split** | Keep as landing workspace (`/`). Keep Artists/Albums/Tracks/Videos tabs + selection-mode Rename/Retag/Monitor/Download (`LibraryFileTools.tsx`). Drop `/library` duplicate alias or redirect to `/`. Split into tab views during rewrite. |
| `pages/ArtistPage.tsx` | `/artist/:artistId` | 2,022 | **Keep & trim** | Keep hero, scope/policy toggle, release-group sections, Videos, overflow actions. **Remove** provider-popularity **Top Tracks** (`ArtistPage.tsx:658-1386`, violates catalog-primary rule; re-source from ListenBrainz in Phase 4). Add optional Appears On & Similar Artists sections in Phase 4. |
| `pages/AlbumPage.tsx` + `EditionsSummaryBar` + `ManageEditionsDialog` | `/album/:albumId` | 2,948 | **Keep & simplify** | Keep Stereo/Spatial edition tabs, `TrackList`, affiliated Videos. Replace heavy `ManageEditionsDialog` (684L) primary flow with inline edition preview switcher (Aurral `?edition=` pattern) + compact Manage Editions drawer for multi-edition curation/plans. |
| `pages/album/ReleaseSwitcher.tsx` | *(none)* | 857 | **Remove** | Dead code (0 runtime importers; only `ReleaseSwitcher.test.tsx`). Already flagged in PR #200 D10. |
| `pages/VideoPage.tsx` | `/video/:videoId` | 957 | **Keep** | Music-video library stays. Keep hero, playback, monitor/download/delete, album link. |
| `pages/dashboard/Dashboard.tsx` | `/dashboard` | 776 | **Remove (split)** | Overloaded 4-in-1 page. Retire `/dashboard` (redirect to `/activity/queue`). Stat cards move to `System → Status`; header task triggers move to `Library` toolbar (Refresh/Scan/Curate) and `Wanted` (Download Missing) and `System → Tasks`. |
| `pages/dashboard/LibraryMaintenancePanel.tsx` | *(in Dashboard)* | 323 | **Remove outright** | **PO correction #1**: delete, do **not** relocate its 4 buttons. Scoped Rename/Retag already exist on Library selection bar, ArtistPage, and AlbumPage; Delete Unmapped belongs naturally on Unmapped Files; housekeeping belongs in System → Tasks. |
| `pages/dashboard/QueueTab.tsx` + `QueueHistoryPanel.tsx` | *(in Dashboard)* | 2,109 | **Merge → Activity** | Move to `/activity/queue` and `/activity/history` as separate sub-views under **Activity**. |
| `pages/dashboard/ActivityTab.tsx` | *(in Dashboard)* | 488 | **Merge → Activity** | Move to `/activity/tasks` (running/recent commands), complementing `System → Tasks` (schedules). |
| `pages/dashboard/ManualImportTab.tsx` + `ManualImportModal.tsx` | *(in Dashboard)* | 2,094 | **Move → Library** | Promote to `/unmapped` under **Library** (Lidarr pattern) with badge when count > 0. Redesign review UX around Picard/Lidarr patterns. |
| `pages/SettingsPage.tsx` + 10 sections | `/settings` | 3,982 | **Keep & extend** | Keep sticky scroll-spy layout. **Add** Media Servers section (wires existing `api/src/routes/media-servers.ts`) and per-provider download concurrency. Add settings search filter (Aurral pattern). |
| `pages/StatusPage.tsx` + `UnmatchedArtistMatchDialog` | `/system/status` | 757+ | **Keep & split** | Split into `/system/status` (health, disk space per Stereo/Spatial/Video root, provider diagnostics, unmatched artists, library stats) and `/system/tasks` (scheduled tasks + Run Now, via `/api/v1/system/task`). |
| `pages/Auth.tsx` | `/auth` | 1,705 | **Merge → Settings** | Keep `/auth` only for first-run onboarding or OAuth callback; move per-provider connect/device-code flows into a `Dialog` triggered directly from `Settings → Providers` (Tidarr `DialogToken` pattern). |
| `pages/AdminLogin.tsx`, `NotFound.tsx` | `/login`, `*` | 221 | **Keep** | Minimal, single-purpose. |
| `components/DataGrid/DataGrid.tsx`, `utils/appEvents.ts`, `LoadingSkeletons.tsx`, `ultrablur/*` | *(shared)* | ~3,000 | **Remove / shrink** | Per PR #200 §3.7: replace custom `DataGrid` with Fluent `DataGrid`, retire `appEvents.ts` in favor of TanStack Query invalidation + single SSE stream, shrink `LoadingSkeletons` to Fluent `Skeleton`, and scope `ultrablur`/glass to hero backdrops (PO decision). |

---

## 2. Best Reference Example per Area (All 12 Areas)

| # | Area | Best Reference(s) | Exact Grounded Reference Paths | What to Adopt (and What to Skip) |
|---|---|---|---|---|
| 1 | **Library** | **Lidarr** (primary) + **Aurral** (secondary) | `.ref_lidarr/frontend/src/Artist/Index/ArtistIndex.tsx:60-250`, `Select/ArtistIndexSelectFooter.tsx:48-174`; `.ref_aurral/frontend/src/pages/LibraryPage.tsx:1-120` | **Adopt**: Lidarr's landing-at-`/` library, switchable Posters/Table views, alphabetical jump bar, inline selection mode with sticky action bar (Monitor, Rename, Retag, Delete), and explicit root filter (`All / Stereo / Spatial / Video`). **Skip**: Lidarr's 4 separate view-options modals and Aurral's friend-library dots. |
| 2 | **Artist Page** | **Aurral** (layout & progressive sections) + **Lidarr** (toolbar actions) | `.ref_aurral/frontend/src/pages/ArtistDetails/ArtistDetailsPage.tsx`, `hooks/useArtistDetails.ts:37-180`; `.ref_lidarr/frontend/src/Artist/Details/ArtistDetails.js:261-620` | **Adopt**: Aurral's clean section rhythm (Hero → ActionBar → Release Groups by type → Videos → optional Appears On & Similar Artists) and progressive non-blocking hydration; Lidarr's explicit `Refresh Metadata` vs `Scan Disk` toolbar split. **Skip**: Aurral's Ticketmaster Shows/News and Deezer 30s preview bar; remove Discogenius's provider-only Top Tracks. |
| 3 | **Album & Edition Picking** | **Aurral** (default & inline preview) + **Picard** (grouping & info density) + **Lidarr** (`AnyReleaseOk`) | `.ref_aurral/frontend/src/pages/album/useAlbumEditions.tsx:85-133`, `backend/services/providers/metadataRanking.ts:371-413`; `.ref_picard/picard/ui/itemviews/basetreeview.py:118-152`; `.ref_lidarr/frontend/src/Components/Form/AlbumReleaseSelectInputConnector.js:28-32` | **Adopt**: Aurral's deterministic default (`standard` = mode track count → running order; `expanded` = longest superset ≤2×) and non-destructive `?edition=<mbid>` preview dropdown with *"Use this edition"* commit; Picard's grouped release labels (`Title (Disambiguation) · N discs · M tracks · Country · Format`); Lidarr's `Auto-switch edition` toggle when unpinned. Keep Discogenius's Stereo/Spatial tabs and optional set-cover curation drawer. |
| 4 | **Search & Add Artist** | **Aurral** (speed & inline add) + **Lidarr** (add options modal) | `.ref_aurral/frontend/src/components/GlobalSearch.tsx:76-120`, `backend/services/libraryManager.ts:684-759`; `.ref_lidarr/frontend/src/Search/AddNewItem.js:93-218`, `Search/Artist/AddNewArtistModalContent.js:43-118` | **Adopt**: Instant dual-source `GlobalSearch` (local FTS5 + parallel remote catalog, no serial artwork loop) with MBID paste support (`mbid:<uuid>`), inline `+ Monitor` quick-action, and an optional Lidarr-style `AddArtistDialog` (Stereo/Spatial/Video scope + edition policy + "Download missing now") when adding with non-default options. Add `/search?q=...` full results page for deep browsing. |
| 5 | **Import Review & Unmapped Files** | **Picard** (matching clarity & tag diff) + **Lidarr** (bulk interactive import) | `.ref_picard/picard/ui/itemviews/__init__.py:494-556,839-883,966-987`, `match_icons.py:25-76`, `match_quality_column.py:48-146`, `metadatabox/tagdiffhtml.py:19-160`; `.ref_lidarr/frontend/src/InteractiveImport/Interactive/InteractiveImportModalContent.js:201-349`, `UnmappedFiles/UnmappedFilesTable.js:188-220` | **Adopt**: Dedicated `/unmapped` page grouped by folder/cluster; Picard's 6-tier match-score indicator, release-level match summary (`matched/total · missing · extra · dupes`), doubtful-match tinting, 3-state AcoustID fingerprint icon, and 3-column `Tag \| Original \| New` inline word/char diff on Retag preview; Lidarr's auto-select valid rows + per-cell picker + bulk dropdown + live re-scoring. |
| 6 | **Downloads & Queue (Activity)** | **Tidarr** (streaming-ripper stage clarity) + **Lidarr** (pause-refresh safety) | `.ref_tidarr/app/src/pages/Processing.tsx:33-96`, `ProcessingList.tsx:25-150`, `ProcessingItem.tsx:26-133`, `DialogTerminal.tsx:12-100`; `.ref_lidarr/frontend/src/Activity/Queue/Queue.js:38-145` | **Adopt**: Tidarr's explicit stage pills (`Queued → Downloading N/M → Tagging/Importing → Done/Error`), stage-specific retry (*Retry import* vs *Retry download*), rate-limit/backoff countdown banner, pause/resume queue, and on-demand per-job log drawer; Lidarr's refresh-blocking while a row dialog is open. Keep Discogenius's provider/quality badges. |
| 7 | **Wanted** | **Lidarr** (primary) + **Aurral** (combined tabs) | `.ref_lidarr/frontend/src/Wanted/Missing/Missing.js:83-117`, `Wanted/CutoffUnmet/`; `.ref_aurral/frontend/src/pages/activity/ActivityMissingPage.tsx` | **Adopt**: Dedicated `/wanted/missing` and `/wanted/upgrades` (cutoff unmet) views with root filter (`Stereo / Spatial / Video`), provider availability badge (so users see *why* something is missing vs unavailable), multi-select **Download Selected**, and **Download All Missing** with confirmation. |
| 8 | **Providers** | **Tidarr** (live OAuth device-code modal) + **Discogenius** (priority & health diagnostics) | `.ref_tidarr/app/src/components/Dialog/DialogToken.tsx:10-105`, `.ref_tidarr/app/src/components/Parameters/TidalPanel.tsx:20-111`; `.ref_tiddl/tiddl/cli/commands/auth.py:20-78`; `.ref_apple-music-downloader/config.yaml.example:4-29`; `app/src/pages/settings/ProvidersSettingsSection.tsx` | **Adopt**: Inline OAuth device-code `Dialog` (live SSE/poll countdown + clickable verification URL, auto-close on success) instead of full-page `/auth` detours; clear capability chips (Hi-Res, Atmos, Video, Lyrics), per-provider concurrency cap, Apple `wrapper-lite` sidecar port/region status, and Deezer ARL expiry warnings in one place. |
| 9 | **Settings** | **Aurral** (instant search) + **Discogenius** (scroll-spy sections) + **Lidarr** (Connect/Media Servers) | `.ref_aurral/frontend/src/pages/Settings/settingsSections.ts:88-120`; `.ref_lidarr/frontend/src/Settings/Settings.js:17-120`; `app/src/pages/SettingsPage.tsx:71-82` | **Adopt**: Keep Discogenius's `/settings` route with sticky left section nav (better than Aurral's modal for dense naming/curation forms), add Aurral's instant setting-search box at top of the nav, and add a **Media Servers** section (Plex/Jellyfin) wiring the already-built `api/src/routes/media-servers.ts`. |
| 10 | **System** | **Lidarr** (Status + Tasks split) | `.ref_lidarr/frontend/src/System/Status/Status.js:18-26`, `System/Tasks/Tasks.js:10-15`; `app/src/pages/StatusPage.tsx:531-677` | **Adopt**: Split into `/system/status` (Health checks, Disk space per Stereo/Spatial/Video root, Provider & Tooling status, Unmatched Artists, Library stats) and `/system/tasks` (Scheduled tasks table with interval, last/next run, and **Run Now**, folding in token/ARL/Apple probes as visible tasks per PR #200 §3.2). |
| 11 | **Discovery** | **Aurral** (UX & section modularity, backed by ListenBrainz/MB) | `.ref_aurral/frontend/src/pages/DiscoverPage.tsx`, `lib/discoverLayout.ts:1-52`, `backend/services/discovery/freshReleases.ts`, `musicDataSource/listenbrainz.ts` | **Adopt**: Optional, toggleable `/discover` route with 3 catalog-primary sections: **Fresh Releases** (calendar/grid for library artists + global), **Similar Artists / Recommended** (ListenBrainz MBID similarity), and **Genres / Tags** browse — all one-click monitorable. **Skip**: RSS news, Ticketmaster shows, Wrapped, friend blends, Deezer/Apple proprietary charts. |
| 12 | **Playlists** | **Aurral** (import/follow adapter UX) + **Jellyfin** (`.m3u8` native indexing) + **Tidarr** (watch list & post-scan Plex sync) | `.ref_aurral/frontend/src/pages/playlists/import/PlaylistImportModal.tsx:38-73`, `backend/services/importLists/importPlaylist.ts:66-178`; `.ref_jellyfin/MediaBrowser.Providers/Playlists/PlaylistItemsProvider.cs:78-278`; `.ref_tidarr/app/src/components/Processing/WatchList.tsx:35-200`, `.ref_tidarr/api/src/services/plex-monitor.ts:15-99` | **Adopt**: Phase 5a read-only Plex/Jellyfin playlist gap view (PR #199 C4), followed by Phase 5b lean **Followable Playlists** (`/playlists`) using Aurral's uniform import/sync UX (preview → sync cadence → pause/resume → reuse owned `TrackFiles` → queue missing) backed by normalized SQLite tables (NOT Aurral's `settings` JSON blob) and `.m3u8` / Plex sync. |

---

## 3. Target Information Architecture & Per-Page Design (Pure Fluent UI v9)

All primitives below are verified in `.ref_fluentui/packages/react-components/react-components/src/index.ts` and installed in `app/package.json` (`@fluentui/react-components` `9.73.0`).

### 3.1 Application Shell & Navigation
- **Shell**: Persistent left `NavDrawer` (`type="inline"` on desktop ≥1024px, collapsing to `OverlayDrawer` + `Hamburger` in a compact top header on mobile). Top header holds only `Hamburger` (mobile), `GlobalSearch` (`SearchBox` + `Popover`), and `ProviderAuthNotice` (`MessageBar` when a provider needs reauth).
- **Primary Nav (`NavDrawerBody`)**:
  1. **Library** (`NavCategory`, default open, landing at `/`):
     - `NavSubItem`: **Artists / Albums / Tracks / Videos** (`/`)
     - `NavSubItem`: **Unmapped Files** (`/unmapped`, with `CounterBadge` when > 0)
  2. **Wanted** (`NavCategory`):
     - `NavSubItem`: **Missing** (`/wanted/missing`)
     - `NavSubItem`: **Upgrades** (`/wanted/upgrades`)
  3. **Activity** (`NavCategory`):
     - `NavSubItem`: **Queue** (`/activity/queue`, with live `CounterBadge`)
     - `NavSubItem`: **History** (`/activity/history`)
     - `NavSubItem`: **Tasks** (`/activity/tasks`, active/recent commands)
  4. **Discover** (`NavItem`, `/discover`) — *shown only when Discovery feature toggle is enabled (Phase 4)*.
  5. **Playlists** (`NavItem`, `/playlists`) — *Phase 5*.
  6. `NavDivider`
  7. **Settings** (`NavItem`, `/settings`)
  8. **System** (`NavCategory`):
     - `NavSubItem`: **Status** (`/system/status`, with `PresenceBadge` warning dot if health check fails)
     - `NavSubItem`: **Scheduled Tasks** (`/system/tasks`)
- **Redirects**: `/library` → `/`, `/dashboard` → `/activity/queue`.
- **Visual discipline**: Pure Fluent v9 tokens (`tokens.colorNeutralBackground1..3`, `tokens.spacingHorizontal*`, `tokens.borderRadiusMedium`) via Griffel `makeStyles`. Keep entity accent hues via Fluent `BrandVariants`; confine `UltraBlurBackground` strictly to Artist/Album hero headers (or remove per PO decision).

### 3.2 Per-Page Fluent UI v9 Blueprints
- **Library (`/`)**: `TabList` (`Artists | Albums | Tracks | Videos`) + `Toolbar` (`SearchBox` filter, root `Dropdown` [`All | Stereo | Spatial | Video`], sort `Menu`, Grid/Table `ToolbarToggleButton`, `Select` toggle, and `MenuButton` for *Refresh Metadata*, *Scan Disk*, *Curate Library*, *Import Artists*). Table view uses Fluent `DataGrid` + `DataGridSelectionCell`. Selection mode reveals a sticky bottom `Toolbar` (`Monitor`, `Unmonitor`, `Download Missing`, `Preview Rename`, `Preview Retag`, `Delete`).
- **Artist Page (`/artist/:artistId`)**: `Breadcrumb` (`Library > Artist`), hero header with poster, bio excerpt, `SplitButton` (Monitor + scope/edition policy menu), and `Overflow` `Toolbar` (`Refresh Metadata`, `Scan Disk`, `Curate`, `Download Missing`, `Rename`, `Retag`, overflow: `Delete`). Collapsible release-group sections (Albums, EPs, Singles, Compilations, Live) with `Badge` indicators for Stereo/Spatial coverage, followed by **Videos** and (Phase 4, optional) **Appears On** & **Similar Artists**.
- **Album Page (`/album/:albumId`)**: `Breadcrumb` (`Library > Artist > Album`), hero with cover, `SplitButton` (Download Stereo / Download Spatial), `Overflow` `Toolbar`. Inline **Edition Bar**: `TabList` for monitored library roots (`Stereo | Spatial`), inline `Dropdown` to preview sibling editions (`?edition=<mbid>`, Picard-formatted labels) with a `MessageBar` ("Previewing edition… [Use this edition] [Cancel]"), plus `Button` opening an `OverlayDrawer` (`ManageEditionsDrawer`) for multi-edition curation and mono-provider plan overrides. Tracklist uses Fluent `Table` / `DataGrid` with `Tag` quality pills and `TrackInfoDialog`.
- **Search (`/search?q=...` + `GlobalSearch`)**: Header `SearchBox` opens a grouped `Popover` (Local Library vs Online Catalog; Artists / Albums / Tracks) with instant `+ Monitor` `Button` and "See all results → `/search?q=...`". Supports pasting MBIDs directly. Shift/alt-click or `…` opens `AddArtistDialog` (root selection, edition mode `standard|expanded`, monitor-all toggle).
- **Unmapped Files (`/unmapped`)**: `Toolbar` (`Scan Disk`, `Auto-Match Selected`, `Fingerprint Selected`, `Ignore`, `Delete Selected`) + folder-grouped `DataGrid` showing Picard 6-tier match `Badge`, 3-state AcoustID icon, release match summary (`matched/total · missing · extra`), and doubtful-match row tint. Clicking a folder opens an `OverlayDrawer` (Interactive Import) with per-row Artist/Album/Edition/Track `Combobox` pickers, live re-scoring, and a 3-column `Tag | Original | New` diff tab for Retag previews.
- **Wanted (`/wanted/missing`, `/wanted/upgrades`)**: `TabList` (`Missing | Upgrades`), `Toolbar` (Root filter `Dropdown`, Availability filter `All | Available | Unavailable`, `Download Selected`, `Download All Missing`), and virtualized Fluent `DataGrid` showing Artist, Album/Track, Root `Tag`, Release Date, and Provider Availability `Badge`.
- **Activity (`/activity/queue`, `/activity/history`, `/activity/tasks`)**: `Toolbar` (Pause/Resume Queue `ToggleButton`, `Retry Failed`, `Clear Finished`, search `SearchBox`). Active rate-limit/backoff renders a `MessageBar` (`intent="warning"`) with countdown + "Retry now". `DataGrid` rows show explicit stage `Badge`, progress (`ProgressBar`), provider `Tag`, and actions (Retry Download vs Retry Import, Cancel, View Log `OverlayDrawer`). Pauses table auto-refresh while any row dialog/drawer is open.
- **Settings (`/settings`)**: Sticky left `Nav` with a top `SearchBox` filtering all setting labels/descriptions. Sections: Media Management (Naming), Metadata Files, Metadata Source, Audio Quality, Music Videos, Curation & Filters, Monitoring, **Providers** (priority list, per-provider concurrency `SpinButton`, capability `Tag`s, inline OAuth `Dialog` + Apple `wrapper-lite` status), **Media Servers** (Plex/Jellyfin config, path mappings, Test & Reconcile buttons), **Discovery** (Phase 4 master switch + sources), Appearance, About.
- **System (`/system/status`, `/system/tasks`)**: Status renders `Card`s for Health Checks (`MessageBar` per warning), Disk Space (`ProgressBar` per Stereo/Spatial/Video root), Library Stats, Provider & Tooling Diagnostics, and Unmatched Artists (`UnmatchedArtistMatchDialog`). Tasks renders a Fluent `Table` of `scheduled_tasks` (including provider auth/ARL/Apple probes) with interval, last/next run, duration, and `Run Now` `Button`.

---

## 4. Page & Data Loading Speed: Root Causes & Fast Design

### 4.1 Why Searching or Adding an Artist Is Slow Today in Discogenius
Traced directly in `app/src/` and `api/src/`:
1. **Search (`GlobalSearch.tsx:438-446`, `useSearch.ts:152-210`, `api/src/routes/search.ts:620-677`)**:
   - 300ms debounce, then **serial** Leg 1 (`remote=false`) → `await` → Leg 2 (`remote=true&local=false`).
   - Inside `search.ts:643-657`, for every remote artist missing an image URL, a **serial `for` loop** calls `await getSupplementalArtistImageUrl(mbid)` (up to 10 sequential HTTP requests to Servarr!) before returning the JSON response, plus per-result synchronous SQLite `SELECT`s on the event loop (`search.ts:625, 682`).
2. **Opening an unmonitored artist (`useArtistPage.ts:23-80`, `artist-query-service.ts:908-918`, `refresh-artist-service.ts:413-517`)**:
   - Frontend waterfalls `section=identity` → waits for `isSuccess` → then fires `albums`, `tracks`, `videos`.
   - On a cold artist, `section=identity` **blocks the HTTP request** on `RefreshArtistService.refreshArtistMetadata` → `servarrMetadata.syncArtist` (external fetch + chunked `Albums` stub writes behind `withSqliteWriteGate` at `servarr-metadata.ts:788-805`) + **3 separate `resolveArtistArtwork` calls** (`servarr-metadata.ts:818`, `refresh-artist-service.ts:459-470`).
3. **Adding / monitoring an artist (`artist-monitoring.ts:313-392`, `artist-pipeline-service.ts:55-315`)**:
   - HTTP `POST /monitor` blocks on `ensurePendingMusicBrainzArtist` (repeating `syncArtist` + 3× artwork fetches) AND waits on `withDbWrite` (which can stall for minutes behind a curation lock, noted at `artist-monitoring.ts:373-374`), plus synchronous `ArtistStatisticsService.refresh`.
   - Async `RefreshArtist` then runs **Phase 1** (full discography hydration: every release group's editions & tracks written serially into SQLite) AND **Phase 2** (all connected providers' tracklist fetches + matching + album reviews + `precacheArtistMediaCovers`) **before emitting its first SSE event** (`artist.refresh.complete` at `artist-pipeline-service.ts:175`). `useArtistPage.ts:6-12` also does **not** listen to `artist.curated`, so curation monitor badges never auto-update.

### 4.2 Three-Way Comparison: Discogenius vs. Lidarr vs. Aurral

| Mechanism | Discogenius (Current) | Lidarr (`.ref_lidarr`) | Aurral (`.ref_aurral`) |
|---|---|---|---|
| **Search** | Local then serial Remote; **up to 10 serial artwork HTTP calls** inside route (`search.ts:643-657`). | Single SkyHook `/search` call (`SkyHookProxy.cs:191-235`); zero albums/tracks fetched. | Dual-debounce local FTS5 + parallel remote `/v1/search` (`GlobalSearch.tsx:76-120`), 24h SQLite cache. |
| **Browse unmonitored artist** | **Blocks HTTP** to write `ArtistMetadata` + all `Albums` stubs into SQLite + 3× artwork calls. | No unmonitored artist page (search modal previews from search JSON only). | **Zero DB writes** (`routes/artists/handlers/details.ts:46-86`); reads cached `/v1/artist/:mbid` JSON directly. |
| **Add / Monitor artist** | Blocks HTTP on `syncArtist` + write lock; async worker bulk-hydrates all editions/tracks + all providers + covers before 1st SSE event. | `AddArtistService.cs:47-64` inserts only `Artist` + `ArtistMetadata` and returns immediately; background `RefreshArtistCommand` bulk-copies albums/releases/tracks into SQLite. | `_addArtist()` (`libraryManager.ts:684-759`) upserts 1 `library_artists` row + returns immediately; **never** bulk-copies discographies into `library_*` until monitored/scanned. |
| **Caching & SWR** | Content-hash skip on DB write; no HTTP/entity SWR cache; no foreground/background rate split. | SkyHook server-side cache + 30m delta feeds (`recent/artist`, `recent/album`, `SkyHookProxy.cs:48-66`). | **L1 LRU** (60s, 50 items) + **L2 SQLite** (`metadata_response_cache`: **7d fresh / +30d stale**, 24h 404 negative cache, `metadataProvider.ts:186-217`); SWR returns stale immediately & revalidates on background limiter (`:589-598`). |
| **Single-flight & Leases** | `SharedArrayBuffer` write mutex + command exclusivity; duplicate HTTP calls can run concurrently. | Command queue deduplication. | `runSharedInflight()` (`sharedInflight.ts:19-87`) with ref-counted `AbortController` + separate foreground/background keys (`metadataProvider.ts:505-507`) + SQLite `job_locks` 120s lease (`releaseMetadataLease.ts:10-53`). |
| **Progressive UI** | Waterfall `identity` → `albums/tracks/videos`; 1 late SSE event; misses `artist.curated`. | SignalR per-entity pushes (`handleArtist`, `handleAlbum`, `handleTrack`, `SignalRConnector.js:135-308`). | Route `modulepreload` (`routes/frontend.ts:33-118`) + pre-React boot prefetch (`theme.js:145-204`) + inline first-24 `appearsOn` + WebSocket updates. |

### 4.3 Proposed Fast Loading Design for Discogenius
1. **Fix Search immediately (S, Low risk)**: Fire local FTS5 and remote search **in parallel** in `useSearch.ts`; delete the serial `getSupplementalArtistImageUrl` loop from `search.ts:643-657` (render search results immediately with whatever image URL the search endpoint returns, or lazy-load artwork client-side via cached proxy URLs); replace per-row local `SELECT`s with one `WHERE mbid IN (...)` batch query.
2. **Add a thin `CatalogResponseCache` with SWR + Single-Flight (M, Low risk)**:
   - Cache external catalog JSON (`/artist/:mbid`, `/release-group/:mbid`, `/search`) with **L1 memory LRU (60s)** + **L2 SQLite (`7d fresh / 30d stale`, 24h 404 negative cache)**, adopting Aurral's `runSharedInflight` and **separate foreground vs background rate limiters** so user clicks never queue behind scheduled refreshes.
   - Browsing an unmonitored artist reads from `CatalogResponseCache` with **zero writes to `Albums`/`AlbumEditions`/`Tracks`**, eliminating write-lock contention during browsing.
3. **Make `POST /monitor` instant and progressive (M, Low–Medium risk)**:
   - On monitor, upsert only `ArtistMetadata` + `LibraryArtists` (from the already-cached artist JSON) and enqueue `RefreshArtist` — return HTTP 202 in <50ms without running `resolveArtistArtwork` or `ArtistStatisticsService.refresh` inline.
   - Emit **progressive SSE events** on the single SSE stream after each phase: `artist.metadata.ready` (after Phase 1 stubs + covers — UI shows full discography in seconds) → `artist.providers.ready` (after Phase 2 — quality/availability pills appear) → `artist.curated` (after Phase 4 — monitor badges update; wire `useArtistPage.ts` to invalidate on `artist.curated`!).
   - Collapse `useArtistPage.ts`'s 2-step waterfall into a single parallel fetch (or one combined `/api/v1/artist/:id/page` payload for cached artists) and hydrate release-group editions/tracks **lazily** on album open or only for monitored release types (not every bootleg/compilation in a 200-release discography).

---

## 5. Discovery Proposal (Optional, Switchable, Open-Data First)

### 5.1 What Aurral Does (Summary of `.ref_aurral/backend/services/discovery/`)
Aurral ships 9 discovery surfaces (`discoverLayout.ts:1-52`):
- **Personalized Recommendations** (`recommendationPipeline.ts:86-120`): seeds from local plays, library artists, favorites, ListenBrainz user stats, and Spotify imports; expands 1st + 2nd-hop similar artists via AurralBrainz `artist.similar` (ListenBrainz Labs data) with Deezer fallback; scores by tag affinity + novelty + diversity/popularity penalties (`safer | balanced | deeper`) with thumbs-up/down/block feedback; 7-day cache in `discovery_cache`.
- **Similar Artists** (`listenbrainz.ts:112-134`): AurralBrainz `artist.similar` → Deezer fallback, rendered on Artist Page.
- **Fresh / Recent Releases** (`freshReleases.ts`, `releaseMetadataSync.ts:15-35`): AurralBrainz `/v1/fresh-releases` projected onto library artists in `library_release_calendar` (6h TTL, 90d window).
- **Trending / Popularity** (`trendingCharts.ts:25-46`): Deezer Charts + Apple Music RSS, resolved to MBIDs via `/v1/ids` (5h TTL).
- **Made For You & Flows** (`discoveryPlaylists.ts`, `mixes.ts`, `flowScheduler.ts`): 3 catalog discovery playlists (*New to You*, *New Releases*, *Deep Cuts*), local library mixes (Daily Mixes, On Repeat, Decade), and user-scheduled **Flows** (mix sliders, tags/excludeTags, related artists, year range).
- **Non-core extras**: RSS news (`news_articles`), Ticketmaster shows, Wrapped reels, friend blends.

### 5.2 Proposed Discogenius Discovery (Phase 4 — Strictly Optional & Switchable)
A master toggle **`discovery.enabled`** (default `false` or user-selectable in `Settings → Discovery`) hides `/discover` and all Artist Page discovery sections completely when off, and runs zero background jobs. Every feature is **MBID-keyed and open-data first** (no Deezer/Apple chart scraping, no RSS news, no Ticketmaster, no Wrapped):

1. **Release Calendar / Fresh Releases** (zero new external dependencies to start):
   - Project upcoming and recent (`[-90d, +90d]`) releases for monitored artists directly from canonical `Albums.release_date` + optional **ListenBrainz Fresh Releases API** (`/1/explore/fresh-releases`, filtered by monitored artist MBIDs or global). Cached 6h in `CatalogResponseCache`.
2. **Similar Artists** (Artist Page rail + `/discover` recommendations):
   - Query **ListenBrainz Labs Similar Artists** (`/1/lb-radio` / `similar-artists` endpoint, or a verified open-license static mirror if AurralBrainz's data license checks out per PR #199 A10), keyed strictly by `artist_mbid`, with user-dismiss (`hidden_artist_mbids`) and one-click `+ Monitor`.
3. **Popular Tracks & Genres / Tags** (replaces deleted provider `ArtistTopTracks`):
   - Source artist top recordings from **ListenBrainz Popularity API** (`/1/popularity/top-recordings-for-artist/:mbid`), mapped directly to canonical `Recordings.mbid`.
   - Browse monitored & discovered artists by MusicBrainz genres/tags.
4. **Optional ListenBrainz User Integration & Lightweight Flows** (Phase 4b, opt-in):
   - If the user enters a ListenBrainz username/token, import their **Weekly Exploration / Weekly Jams** JSPF playlists (feeding directly into the Phase 5 Playlist system) and use their top artists as recommendation seeds (Aurral's `safer | balanced | deeper` slider).
   - **Skip Aurral's full Flows engine** in Phase 4: ListenBrainz's own `lb-radio` + JSPF Weekly playlists deliver 80% of the value with 5% of the code.

---

## 6. Followable Playlists Proposal (Beyond Read-Only Plex/Jellyfin)

### 6.1 Exactly How Aurral Does Followable Playlists
Verified in `.ref_aurral/backend/services/importLists/` and `services/playlists/`:
1. **10 native external sources** behind one `ImportList` adapter (`importPlaylist.ts:66-178`): `spotify-playlist` (OAuth), `listenbrainz-playlist` & `listenbrainz-createdfor` (JSPF API, `listenbrainzPlaylists.ts:1-60`), `lastfm-station` (public JSON, `lastfmStations.ts:4-45`), `youtube-music-playlist` (public `?list=` via `youtubei.js`, `youtubeMusicPlaylists.ts:11-89`), `deezer-playlist` (public API, `deezerPlaylists.ts`), plus internal `aurral-discovery`, `aurral-mix`, `aurral-community`, `aurral-share`. *(No Apple Music playlist importer; M3U is one-shot.)*
2. **Follow UX** (`PlaylistImportModal.tsx:38-73`, `editorialPlaylists.ts:192-193`): user pastes a URL or picks a playlist → previews tracks → sets `syncEnabled`, `syncIntervalHours` (`6 | 12 | 24 | 72`), and `keepRemovedTracks`.
3. **Storage quirk to AVOID**: Aurral stores all playlists as one giant JSON array in `settings` (`"staticPlaylists"`, `flowPlaylistConfig.ts:367, 383`), forcing whole-array rewrites, 2s cross-process cache invalidation, and complex `canonicalJobId` linking.
4. **Scheduled Sync & Auto-Download** (`systemTasks.ts:337-344`, `importListSync.ts:27-280`, `playlistLibrary.ts:173-310`, `fileReuse.ts:1-160`):
   - Every 30 minutes, `import-list-sync` checks due playlists (`now - max(lastSyncAt, lastSyncFailedAt) >= syncIntervalHours`). It auto-disables on `PLAYLIST_SOURCE_GONE` and skips disconnected OAuth sessions.
   - Imported tracks are batch-resolved via ISRCs/provider IDs to MBIDs (`catalogueIds.ts:8-38`, with a 20s-delayed async `playlistMbidEnrichmentService.ts` backfill).
   - `linkTracksToLibrary()` checks existing library files on disk (`fileReuse.ts`) to reuse already-owned tracks without re-downloading, then enqueues missing tracks into `download_jobs` with `cause: { kind: "playlist", playlistId }`.

### 6.2 Proposed Lean Design for Discogenius (Reconciling PR #199 C4 + Issue #204)
Build in two clean increments so we never overbuild upfront:
- **Phase 5a — Read-Only Player Playlist Gap View (PR #199 C4)**:
  - Extend existing `PlexClient` / `JellyfinClient` (`api/src/services/media-servers/`) to list playlists from the user's media server, match tracks against local `TrackFiles` / `Recordings`, and display owned vs missing tracks with one-click **Queue Missing**. Zero new DB tables required.
- **Phase 5b — Followable External Playlists (Lean, Normalized, Catalog-Primary)**:
  - **2 small SQLite tables** (instead of Aurral's `settings` JSON blob):
    - `Playlists` (`id`, `name`, `source_kind` [`manual | listenbrainz | tidal | apple | deezer | youtube | spotify | m3u`], `external_id`, `source_url`, `sync_enabled`, `sync_interval_hours`, `keep_removed_tracks`, `target_library_id` [Stereo default, optional Spatial], `auto_download`, `last_sync_at`, `last_error`).
    - `PlaylistTracks` (`playlist_id`, `position`, `recording_mbid`, `provider_item_id`, `raw_artist`, `raw_title`, `raw_isrc`, `track_file_id`, `status` [`owned | queued | missing | unavailable`], `added_at`).
  - **Sourcing**: Reuse Discogenius's **existing streaming provider adapters** (add one optional `listPlaylistTracks(playlistUrlOrId)` capability method on `StreamingProvider` for TIDAL, Apple Music, Deezer, YouTube Music, Spotify) + one core **ListenBrainz JSPF** reader (`weekly-jams`, `weekly-exploration`, user playlists). No new scraping frameworks needed — `ytmusicapi` and provider auth already exist!
  - **Matching & File Reuse**: Resolve imported tracks via ISRC / provider-item match / `provider-track-matcher.ts` to canonical `Recordings`. Check `TrackFiles` (matching `recording_mbid` in the target library root) first to **reuse owned files** without duplicating downloads.
  - **Auto-Download (opt-in per playlist)**: When `auto_download = 1`, enqueue only unresolved-on-disk tracks via the existing `DownloadQueue` as standalone track requests (never auto-monitoring the whole artist/album unless the user explicitly clicks *Monitor Artist/Album*).
  - **Sync & Player Output**: One scheduled task `sync-playlists` (every 30m, checks due playlists, Tidarr-style pause toggle per playlist). Materialize relative-path `.m3u8` files inside the target library root (auto-indexed by Jellyfin via `PlaylistItemsProvider`) and optionally push to Plex after scan completes (Tidarr `plex-monitor.ts:15-99` pattern).

---

## 7. DB & Architecture Comparison (Entity & Responsibility Level)

Respecting **PO correction #2**: do **not** drop tables/columns merely because they are unused today; only remove items that are clearly dead (0 readers/writers) or duplicated, with per-item justification.

| Responsibility | Lidarr (`.ref_lidarr`) | Aurral (`.ref_aurral`) | Discogenius (Current) | Adopt / Skip Call |
|---|---|---|---|---|
| **Canonical Catalog** | 4 tables (`ArtistMetadata`, `Albums`, `AlbumReleases`, `Tracks`); bulk-copied on artist add. | **Not in library DB** — lives in `metadata_response_cache` (AurralBrainz JSON); only monitored/owned entities enter `library_*`. | 18 tables (`ArtistMetadata`, `Albums`, `AlbumEditions`, `Recordings`, `Tracks`, credits, aliases, relations, barcode index). | **Adopt** Aurral's on-demand `CatalogResponseCache` for browsing/unmonitored artists so catalog JSON doesn't trigger bulk SQLite writes. **Keep** Discogenius's canonical tables for monitored artists (required for edition curation & multi-root tracking). |
| **Library & Monitoring** | Mixed into `Artist`/`Album`/`AlbumRelease` boolean `Monitored`; 1 root, 1 monitored release per album. | `library_artists`, `library_albums`, `library_tracks`, `library_management`, `library_monitoring_exclusions`. | Separated 4th authority: `Libraries` (Stereo/Spatial/Video), `LibraryArtists`, `LibraryAlbums`, `LibraryEditions`, `LibraryUserExclusions`, `LibraryVideos`. | **Keep** Discogenius's 4-authority split and 3 roots — strictly superior to both Lidarr and Aurral for Atmos + Video + user-lock safety. |
| **Provider Availability & Plans** | None (transient indexer queries). | `download_provider_work` only; no persistent provider catalog or composite plans. | `ProviderItems`, `ProviderEditionMembers`, `ProviderItemAudioVariants`, typed `Provider*Matches`, `AcquisitionPlans*`. | **Keep** — core differentiator for mono-provider set-cover and avoiding duplicate downloads. Fix provider-contract leaks per PR #200 §3.5. |
| **Files & Sidecars** | `TrackFiles` + `MetadataFiles` / `LyricFiles` / `ExtraFiles` (1 root). | `library_media_files`, `custom_artwork`, `audio_loudness`. | `TrackFiles` (31 indexes), `UnmappedFiles`, 6 sidecar + join tables, 8 `Artwork*` state tables. | **Skip** dropping future-useful metadata tables blindly; **do** remove confirmed duplicates (`AlbumLibraryIndex`, `domain-baseline.ts`, 12 `migrate*` boot shims, duplicate indexes, 12 dual-FK sync triggers per PR #196/#200). |
| **Search Index** | SQL `LIKE` on small tables. | 1 FTS5 table (`library_search_fts`) + `library_search_documents`. | 3 FTS5 tables (18 shadow tables + 24 triggers). | **Adopt** Aurral's single-FTS5 pattern (batch-updated after refresh rather than 24 row triggers); retire redundant `CatalogSubstringSearch` once verified. |
| **Jobs, Queue & Locking** | `Commands` + `ScheduledTasks` + WAL + `BusyTimeout=1000` (0 custom locks). | `jobs`, `job_locks` (lease), `job_schedules`, `download_jobs` + separate `backgroundWorkerProcess`. | `commands` + `DownloadQueue` (shadow rows) + 5 `worker_threads` + 4 `SharedArrayBuffer` lock fabrics. | **Adopt** Aurral's DB lease + single-flight dedup for metadata fetches; follow PR #199 C2 (measure & fix hot-path writes first; decide on collapsing workers/locks only after timings). |
| **Playlists & Discovery** | `ImportLists` only (adds artists/albums, no playlists). | 6 discovery tables + `settings` JSON blobs for playlists/flows + ~25 auth/social/Subsonic tables. | None (only provider `ArtistTopTracks`). | **Adopt** lean normalized `Playlists` + `PlaylistTracks` (Phase 5b) and `CatalogResponseCache` for ListenBrainz discovery (Phase 4). **Skip** Aurral's JSON-in-`settings` playlists, Subsonic, social hub, news, shows, Wrapped. |

---

## 8. Features to Adopt — Summary Matrix (Effort & Risk)

| Feature / Change | Source Reference | Phase | Effort | Risk |
|---|---|---|---:|---:|
| Remove `LibraryMaintenancePanel` (not move) + dead `ReleaseSwitcher` & D10 modules | PO #1 / PR #200 | 1 | **S** | **Low** |
| Parallelize Search + remove serial `search.ts:643-657` artwork HTTP loop | Aurral / audit | 1 | **S** | **Low** |
| Expose existing Media Servers (Plex/Jellyfin) in Settings + `Settings` search filter | Lidarr / Aurral | 1 | **S** | **Low** |
| Target Fluent UI v9 `NavDrawer` IA (Library, Wanted, Activity, Settings, System) + retire `/dashboard` | Lidarr / Fluent v9 | 1 | **M** | **Low** |
| `CatalogResponseCache` (L1 LRU + L2 SQLite SWR 7d/30d) + `runSharedInflight` + fg/bg rate split | Aurral | 1–2 | **M** | **Low–Med** |
| Instant `POST /monitor` + progressive SSE (`metadata.ready` → `providers.ready` → `curated`) + wire `artist.curated` | Lidarr / Aurral | 1–2 | **M** | **Low–Med** |
| Inline `?edition=` preview switcher + deterministic `standard`/`expanded` default + Picard release labels | Aurral / Picard / Lidarr | 2 | **M** | **Low–Med** |
| `/unmapped` redesign: Picard 6-tier match badges, match-quality summary, 3-state AcoustID icon, inline Tag Diff | Picard / Lidarr | 2 | **M** | **Low** |
| Activity Queue upgrades: Tidarr stage pills, stage-specific retry, rate-limit banner, log drawer, modal refresh-pause | Tidarr / Lidarr | 2 | **S–M** | **Low** |
| Inline Provider OAuth device-code `Dialog` + per-provider concurrency setting | Tidarr / `tiddl` | 3 | **S** | **Low** |
| Optional switchable Discovery (`/discover` Fresh Releases + ListenBrainz Similar Artists + Popularity Top Tracks) | Aurral / ListenBrainz | 4 | **M** | **Low** |
| Phase 5a Read-only Plex/Jellyfin playlist gap view → Phase 5b Followable Playlists (2 tables, reuse `TrackFiles`, `.m3u8`/Plex sync) | Aurral / Jellyfin / Tidarr | 5 | **M** | **Low–Med** |

---

## 9. Open Questions for Robert

1. **UltraBlur & glass surfaces**: Should we keep `UltraBlurBackground` only on Artist/Album hero banners and use clean Fluent v9 neutral surfaces everywhere else (faster, simpler, pure Fluent v9), or keep the full-page glass layer?
2. **`ArtistTopTracks` removal timing**: Delete the current provider-popularity Top Tracks section from `ArtistPage.tsx` now (as part of deletion-first cleanup), or leave it until Phase 4 replaces it with ListenBrainz Popularity?
3. **Default edition mode for new artists**: Make Aurral's `standard` (most common track count → running order) the default for new artists with an explicit `expanded` toggle, while keeping `enable_redundancy_filter` as the optional multi-edition set-cover mode?
4. **Search-to-Add interaction**: Should clicking `+` on a search result immediately monitor with default library settings (Aurral speed, 1 click), or open a compact Lidarr-style `AddArtistDialog` to pick Stereo/Spatial/Video scope first? (Proposal: 1-click `+` for defaults, `…` / secondary button for options dialog.)
5. **Followable Playlists scope**: Confirm the two-step approach — Phase 5a read-only Plex/Jellyfin gap view first, then Phase 5b followable playlists (`Playlists` + `PlaylistTracks`) using existing provider adapters + ListenBrainz JSPF + `.m3u8` export?
6. **Discovery default state**: Should `discovery.enabled` default to `off` (opt-in in Settings) or `on` (with one-click hide in Settings) once Phase 4 lands?
