# Handoff

## Branch & state
- `v2.52.0` (`d4ebff46`) is **live on Primula** (`192.168.1.50:3737`) — **leave Primula untouched** until fundamental WSL lab verification is complete.
- `v2.53.0` (`919ddd54`) Docker image exists on Docker Hub, **intentionally not rolled out** yet.
- `fix/after-2.53.0` (PR #491, kept under `## [Unreleased]`, **no `v2.54.0` tag**) adds Wave 11:
  - `3999168f`: optional **Refresh monitored artists now** prompt after catalog mode switch + **Retry refresh** / **Re-evaluate plan** / **Review editions** actions on deferred-refresh notices in `AlbumPage`.
  - `cde5bf54`: eliminated cold HDD heap reads in `GET /api/v1/stats` (`monitored_albums AS MATERIALIZED` + partial `idx_track_files_artist_audio`), artist `/page` `wanted_groups` / `ranked_library_state`, and `ArtistTopTracks`.

## Live Primula state (`192.168.1.50:3737`, running `2.52.0`)
- After 23.5 min uptime: `eventLoopLag` p99 **25.59 ms** / max **1.79 s**; `writeLock maxWaitMs` **17.6 s**.
- **All server apps are running again** (per Robert, 2026-12-26 22:18 CET) — keep this in mind when comparing live HDD timings/latency against earlier runs when the 15 apps were stopped.
- Downloads **enabled** (`isPaused: false`). Provider priority: **Deezer > Apple Music**.
- Temporary ZFS snapshots `@pre-2.50.0`, `@pre-2.51.0`, and `@pre-2.52.0` all destroyed after verification.

## Current focus (fundamental validation in WSL — NO rapid releases)
1. Stop tagging per-wave releases; consolidate changes under `[Unreleased]` until verified end-to-end.
2. Clean WSL lab `~/dg-lab` running against a disposable copy `~/dgdb/lab.db` of the real 5.6 GB DB (`config-compact/discogenius.db`):
   - `PRAGMA quick_check` & `PRAGMA foreign_key_check` + `initDatabase()` timing.
   - Real-data cold/warm endpoint timings (`/stats`, David Guetta, Bastille, Bakermat, queue, commands, storage).
   - Deep audit of curation/duplicates (Bastille, Bakermat, Amy Winehouse + worst 10 artists), matching anomalies, unmapped files (*Teach Me Tonight*, *Rattler*), and acquisition plans.
   - Browser UI/UX walkthrough (desktop & phone, dark & light) vs. Robert's 24–25 Dec feedback and `.ref_*` repos.
3. Only ship a consolidated release and touch Primula after the WSL lab audit is green.
