# Session Handoff

- **Issue**: #235 (2.30.x → 3.0 prep), synced with `main` (`1f6c7f03`, release 2.30.4).
- **Merged PRs**:
  - PR 1 (#239): slow endpoints, matcher replay, unmatched artists index, write-batch cap, `/queue/details` removal.
  - PR 2 (#240): `ConvertLossless` hands each pool worker a whole album.
  - PR 4 (#237): `docs/handover/deduplication-review.md` baseline audit.
  - PR 5 (#238): `docs/handover/` architecture, known issues, and Fluent 3.0 UI plan.
- **Open PRs (ready for review)**:
  - **PR 3 (#241, `agent/issue-235-cleanup`)**: dead code, unused curation paths (`lockedEditionIds`/`locked_selection`, `reasonByReleaseGroupId`, `releasableFileEditionIds`), dead modules (`scan-policy.ts`, `playback-segment-worker.ts`, `artist-coverage-optimizer.ts`, `response.ts`), unused util exports, and stale doc fixes (`ARCHITECTURE.md`, `STREAMING_PROVIDER_PLUGIN_CONTRACT.md`, `ULTRABLUR_DOCUMENTATION.md`). Verified with full `yarn ci` (exit 0; 2,921 API tests, 1 clone-flake file `album-command-service.test.ts` passed 8/8 on isolated retry, 3 skipped, 0 failing; lint/typecheck/app tests/build green).
  - **PR 4b (#242, `agent/issue-235-dedup-target-model`)**: docs-only extension to `docs/handover/deduplication-review.md` (§9–§10) covering target rule vs. today (cases A–K, dry-run procedure, plain-words JP summary), formal hierarchical weighted set-cover ILP model ($\beta \gg \lambda \gg \alpha \gg c_e$), availability-aware coverage ($R_{\text{coverable}}$ + wanted list), controlled cross-provider per-track gap-fill policy, `.ref_*` survey (Picard, Lidarr, Aurral, Jellyfin, Kodi), worked examples, and migration plan.
  - **PR 5b (#243, `agent/issue-235-handover-3.0-options`)**: docs-only extension to `docs/handover/known-issues-and-3.0.md` (§6–§7) covering 3.0 architecture options (TS/Node vs. .NET/C# vs. Rust; SQLite WAL vs. Postgres; subtract-before-add order) and lean track-file provenance (`TrackFiles` columns + `history_events` retention/pruning + low-key UI badges).
- **Not done / needs live data or PO decision**:
  - Re-measuring `[SQLITE-WRITE]` holders (`download:schedule`, `handoff:import:file-record`, `statistics:projection-batch`, `metadata-backfill:file`) on 2.30.4+ production logs.
  - PR 2 follow-up: PR #240 grouped `ConvertLossless` per album, but did not yet add HDD-permit yielding to imports/downloads or `BackfillReplayGain` album-level permit sharing (requested in #235 comment 7487357947).
- **Live-verified**: not live-verified (cloud runner, no LAN, no production DB clone).
