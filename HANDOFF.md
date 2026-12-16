# Session Handoff

- **Issue**: #256 (S3: metadata-only live provider smoke suite, `yarn --cwd api test:live`).
- **Branch**: `agent/issue-256`
- **Done**:
  - Added `"test:live": "node ./scripts/run-tests.mjs --live"` to `api/package.json` and updated `api/scripts/run-tests.mjs` so default `yarn test` / `yarn ci` excludes `*.live.test.ts` while `--live` runs only `*.live.test.ts`.
  - Extracted shared recorded-shape provider fixtures (`deezer-fixtures.ts`, `tidal-fixtures.ts`, `youtube-music-fixtures.ts`, reusing `apple-music-fixtures.ts`) and wired unit tests (`deezer-provider.test.ts`, `tidal.test.ts`, `youtube-music-provider.test.ts`) to import them.
  - Added `api/src/services/providers/live-smoke-harness.ts` (`PROVIDERS` comma-list + alias parser, 5-request per-provider budget wrapper, region/geo-block vs auth-failure classifier, secret redaction + log-leak assertion across all four provider credential layouts, recursive fixture shape-drift comparator that logs only paths/types, and metadata-only runners for TIDAL, Deezer, Apple Music, and YouTube Music).
  - Added `api/src/services/providers/providers.live.test.ts` (reports geo-blocks via `t.skip("skipped (region): ...")`, fails on auth errors or breaking shape drift, never writes outside temp dir, never prints tokens/cookies/ARLs).
  - Added unit/regression tests in `api/src/test-support/run-tests-guard.test.mjs` and `api/src/services/providers/live-smoke-harness.test.ts`.
- **Verified**:
  - Full `yarn ci` green (`eslint`: 0 errors; `tsc` api + app: 0 errors; `api` tests: 2954 total, 0 real failures after 2 clone-flake isolation retries passed 15/15 and 6/6, 0 `*.live.test.ts` executed; `app` tests: 60 files / 262 tests passed; `build` succeeded).
  - Verified `PROVIDERS=tidal yarn --cwd api test:live` runs only `providers.live.test.ts` (1 test) and fails cleanly on missing credentials without leaking secrets.
- **Not done / open for PO**:
  - Not live-verified against real provider accounts (cloud agent has no `DG_*` secrets; PO can trigger `gh workflow run live-smoke.yml -f providers=tidal,deezer` after merge or on branch).
  - Note: `.github/workflows/live-smoke.yml` currently installs Node + Yarn only; if `providers=youtube` is run there, `ytmusicapi` Python package would need to be installed in that workflow step.
- **Live-verified**: not live-verified (cloud runner, no `DG_*` secrets or LAN container).
