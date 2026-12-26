# Handoff

## Branch & state
- Branch: `fix/after-2.49.0` (built on top of `2.49.0` / `6811ce4a`).
- Merged at `ec023c51`: Waves 1–3 (canonical track/recording credits, Plex/Jellyfin playlist sync via API, blocked queue & live command pagination, `sqliteWriteLock` label bounds + sidecar disk I/O moved out of write gate, stereo/video import hardening + 20s video dedup + lossless FLAC encoder loop fix, metadata-mode naming & progress unification, zero ESLint warnings, dead `app/src/components/cards/index.ts` deleted).
- Wave 4 (this branch):
  - `offers-docs`: structured `rejectedOffers[]` & `curationOutcomes[]` on `AlbumContract`, `GET /api/v1/album/:albumId`, and `GET /api/v1/album/:albumId/page`; collapsed Fluent UI v9 `RejectedOffersDisclosure` on `AlbumPage`; pruned `docs/TASKS.md` and refreshed this handover. Kept `api/src/contracts/auth.ts` and `api/src/contracts/release.ts` because `app/src/pages/Auth.tsx` and `app/src/services/api.ts` import them via `@contracts/*`.
  - Parallel Wave 4 workers (`integrate-lanes`, `queue-artist-perf`): integration lane fixes and queue/artist-page read-worker optimizations.

## Live Primula state (`192.168.1.50:3737`, running `2.49.0`)
- Refresh & FLAC work actively running on `2.49.0`.
- Provider order: Deezer above Apple Music.
- Downloads are **enabled**.
- Plex sync/cleanup: approved only **after** cleanup finishes.
- **15 stopped server apps** remain stopped and need to be restarted after the live round finishes.
- **Automation:** consider setting up an auto-resume `/automation` once this round completes so paused jobs and follow-ups recover cleanly.

## Verification & not yet verified
- Wave 4 `offers-docs` changes verified locally with targeted API tests, Vitest, `typecheck`, `lint`, and `app build` (not pushed, not live-verified on Primula yet).
- Full `yarn ci` and WSL Linux API suite are gated after Wave 4 branches merge.

## Next steps
1. Merge Wave 4 branches onto `fix/after-2.49.0` and run full `yarn ci` + WSL Linux API suite.
2. Release `fix/after-2.49.0` and deploy to Primula; verify on **Bastille** and **Bakermat**:
   - Event loop lag / `GET /api/v1/command` / `GET /api/v1/artist/:mbid/page` / `GET /api/v1/queue` latency.
   - `sqliteWriteLock.byLabel` slot count stays bounded under sustained rematch traffic.
   - Rejected offers accordion & curation outcomes render cleanly on desktop and mobile (dark & light).
3. Restart the **15 stopped server apps** after the live round completes, then proceed with Plex cleanup checks.
