# Session Handoff

- **Issue**: #277 (exploratory UI pass, findings only), branch `agent/issue-277`.
- **Done**:
  - Ran the pass on the built app against two throwaway runtimes: the seeded 168k fixture (`seedScaleFixture()`) and an empty first-run DB. A `--require` preload blocked all non-loopback sockets and DNS in the API; Playwright aborted non-loopback browser requests.
  - Report, coverage table, measurements and finding screenshots are in `docs/exploratory/2026-12-17-issue-277/`. No product code changed.
  - Filed issues: #278 (P1, album monitor contradiction / disabled-library readers), #279 (P1, naming template validation), #281 (P1, false-empty states, empty-library search double catalog call), #280 (P2, library path validation / env override), #282 (P2, offline + reconnect), #283 (P2, Tracks/Videos scroll perf), #284 (P2, accessibility), #285 (P3, batch of low-severity items).
  - Commented on #277 with what was covered, what was stubbed and the issue links.
- **Stubbed**: remote catalog unreachable; `/media-cover` answered with SVGs for the materials and contrast checks only; 5xx via route interception; offline via `setOffline`; no providers or tiddl.
- **Live-verified**: not live-verified (cloud runner, no LAN, no provider tokens).
- **Open questions for PO**:
  - #278: should rows in a *disabled* library count toward monitored or downloaded anywhere? The readers disagree today.
  - #285 item 7: should removing an in-progress queue item ask for confirmation?
