# Exploratory UI pass — issue #277 (2026-12-17)

Findings only; no product code was changed. Each finding is filed as its own
follow-up issue (linked from the #277 comment). Screenshots in this folder are
referenced by those issues.

## Filed issues
| # | Severity | Finding |
|---|---|---|
| #278 | P1 | Album page shows "Monitored" and "Unmonitored by you"; disabled-library rows count in some readers (also Videos tab vs `/stats`) |
| #279 | P1 | Naming template accepts unterminated tokens and saves them; unsaved edits dropped on navigation |
| #281 | P1 | False-empty states: catalog failure → "No results"; empty-library local search 500s and double-calls the catalog; unmapped 500 → empty |
| #280 | P2 | Relative library paths accepted; env path overrides invisible in Settings |
| #282 | P2 | Offline skeletons forever; Settings no recovery / no Retry |
| #283 | P2 | Tracks/Videos scroll jank, unbounded DOM, 250–300 ms per Tracks page |
| #284 | P2 | Unnamed progress bars (axe), dialog focus not restored, no arrow-key search navigation |
| #285 | P3 | Batch: Google Fonts request, pause no-op, broken search image, naming, icon semantics, console warning, remove without confirm |

## Environment
- Build: `yarn build` at `b07594c5` (main at the time). API served the built
  app (`node api/dist/index.js`) with `DISCOGENIUS_DISABLE_DOWNLOADS=1`,
  `DISCOGENIUS_DISABLE_MONITORING=1`, `DISCOGENIUS_DISABLE_SCHEDULER=1`.
- Two throwaway runtimes under `/tmp` (own `DISCOGENIUS_CONFIG_DIR`/`DB_PATH`):
  - **seeded**: `initDatabase()` then `seedScaleFixture()` with defaults →
    1,000 artists (500 monitored), 16,830 albums, 168,300 tracks,
    168,000 TrackFiles, 50,000 commands, 2,000 waiting queue rows (seeding took 32 s).
  - **empty**: `initDatabase()` only (first-run state).
- **Outbound network blocked** in the API process by a `--require` preload that
  refuses every non-loopback socket and DNS lookup and logs the attempt. During
  the pass it blocked `api.lidarr.audio:443` (catalog search, 30 attempts)
  and `api.github.com:443` (update check, 2). In the browser, Playwright aborted
  every non-loopback request; the only one was `fonts.googleapis.com` (see #285).
  No live provider or metadata call succeeded. `live-smoke.yml` was not touched.
- Playwright 1.58 headless Chromium on a shared CI runner (no GPU), widths
  400 / 1280 / 1440 px, light and dark (`discogenius-theme` localStorage key +
  `colorScheme`).

## What was stubbed
- Remote catalog (Servarr metadata / MusicBrainz): unreachable, so every
  "add artist" discovery path ran against a failing catalog.
- Artwork: the fixture has no image files, so `/media-cover/*` returns 404. For the
  materials and contrast checks only, `/media-cover/*` was answered with a
  same-origin SVG gradient (bright, dark and two-colour variants).
- API 5xx: per-endpoint Playwright route interception returning `500 {"error":"simulated"}`.
- Offline: `browserContext.setOffline(true)` after the first load.
- Providers: none connected; tiddl absent (downloads disabled).

## Coverage
| Area | Checked |
|---|---|
| First run / loading | Empty library at 3 widths × 2 themes: correct empty state, no false empty while loading; skeletons clear in 230–420 ms. |
| Library (168k) | 4 tabs, sort (Alphabetical/Date Added/Popularity), filters, select mode (select, bar actions), grid↔table toggle, infinite scroll frame times per tab and view. |
| Artist / album / video | Header, track list, monitor toggle, download (disabled reason), More menu, edition Edit dialog, track info dialog. |
| Global search | Debounce (one local + one remote request 300 ms after last key), library-first results, Enter → top result, Escape, click-outside, catalog down, empty-library add flow. |
| Activity | Queue pause, reorder (move to bottom), remove; history list and filter; unmapped list. |
| Settings | All 10 sections render; naming template validation; path validation; blur-to-save; navigation with unsaved edit; Providers empty state. |
| System status | Renders all sections incl. 7 providers, import backlog (500 unmatched). |
| Dialogs / menus | Focus on open, focus trap, Escape, click-outside, focus return, smoke/solid fill. |
| Errors | 404 route, 500 on 12 endpoint groups, offline + reconnect. |
| Accessibility | axe WCAG 2.1 A/AA on 10 routes at 400/1280/1440 dark + 1280 light; keyboard Tab walk (35 stops) on 4 pages at 1280 and 400; skip link; contrast over bright and dark artwork in both themes. |
| Materials | Neutral base vs UltraBlur per page, crossfade samples, blurred-element count at rest / menu / dialog, card and layer fills, reduced transparency, forced colours, reduced motion. |

## Measurements (seeded, dark)
- Route → `<main>` visible: 113–277 ms; loaders cleared: 120–538 ms (all 10 routes, 3 widths).
  The queue keeps 4 progress indicators by design (2 fixture rows are "downloading").
- Library tab switch → first page painted: Artists 371 ms, Albums 383 ms, Tracks 431 ms, Videos 487 ms.
- Scroll: 40 × 900 px steps, 120 ms apart, 1440×900. Frame times are from `requestAnimationFrame` deltas
  on a GPU-less runner, so absolute values are pessimistic; compare rows with each other.

  | View | p50 | p95 | p99 | frames > 50 ms | DOM nodes after |
  |---|---|---|---|---|---|
  | Artists grid | 16.7 | 33.3 | 49.9 | 1 | 8,809 |
  | Artists table | 16.7 | 16.7 | 16.8 | 0 | 23,817 |
  | Albums grid | 16.7 | 33.4 | 50.0 | 1 | 12,209 |
  | Albums list | 16.7 | 33.3 | 33.4 | 0 | 25,518 |
  | Tracks | 16.7 | 66.6 | 116.6 | 16 | 23,585 |
  | Videos grid | 33.2 | 116.7 | 133.4 | 28 | 24,462 |
  | Videos list | 16.7 | 50.0 | 66.7 | 6 | 43,217 |

- Server time per page (browser `responseEnd`): `GET /api/v1/track?limit=50&offset=N` 252–305 ms;
  `GET /api/v1/album?limit=50&offset=N` 147–161 ms.

## Passed (no issue filed)
- 404 route, artist/album/video 500 → error state + Retry; System status 500 → "Try again".
- Dialogs (Edit edition, Track info): solid `#202020` fill, 8 px radius, `rgba(0,0,0,.3)` smoke,
  focus moves in and stays trapped, Escape closes.
- Materials: neutral base on library/settings/queue/status; one UltraBlur layer on artist/album/video;
  album→album crossfade ramps 0→1 over ~400 ms; reduced motion swaps instantly; only one
  `backdrop-filter` element at rest (header chrome), menus and the search popover use Acrylic;
  reduced transparency removes every backdrop filter and makes layer/card fills solid.
- axe colour-contrast: 0 violations over bright and dark artwork in both themes.
- Skip link becomes visible on focus and moves focus to `#main-content`.
- Global search: 300 ms debounce, one local + one remote request per settled query, Enter opens the top result.
