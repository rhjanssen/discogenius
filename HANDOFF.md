# Session Handoff

- **Issue**: #293 (P1 batch from backend functional review #290: 21 P1 findings across 7 subsystems), branch `agent/issue-293`, based on `main` (`8a88258e`).
- **Done**:
  - Fixed all 21 P1 findings from `docs/exploratory/2026-12-21-functional-review/README.md`:
    - Downloading: F-01 (`apple-music-backend.ts`, `download-processor.ts`), F-02 (`download-child-process.ts`, `tiddl-backend.ts`, `apple-music-backend.ts`, `yt-dlp-backend.ts`, `streamrip-backend.ts`), F-03 (`download-processor.ts`).
    - Storing & Moving Files: F-07 (`path-utils.ts`, `file-mutation-journal.ts`, `library-cleanup-journal.ts`), F-08 (`media-file-rewrite.ts`, `organizer.ts`, `import-finalize-service.ts`, `move-artist-service.ts`).
    - Converting & Transcoding: F-14 (`audioUtils.ts:convertToMp4`), F-15 (`lossless-library-conversion.ts`, `acquisition-file-verification.ts`), F-16 (`quality-profile-transcoder.ts`, `library-quality-conform.ts`).
    - Tagging & Labeling: F-21 (`media-tag-io.ts`), F-22 (`mutagen-cover-bridge.py`), F-23 (`media-tag-io.ts`).
    - Metadata & Artwork: F-30 (`media-cover-image.ts`), F-31 (`media-cover-service.ts`), F-32 (`servarr-metadata-catalog-provider.ts`, `musicbrainz-video-service.ts`, `mb-transient-retry.ts`, `local-musicbrainz-catalog-provider.ts`).
    - Import & Matching: F-37 (`import-matching-utils.ts`), F-38 (`library-scan.ts`), F-39 (`canonical-manual-import-service.ts`), F-40 (`fingerprint.ts`, `acoustid-identification-service.ts`).
    - DB Writes & Concurrency: F-45 (`projections.ts`, `track-library-index-service.ts`), F-46 (`database.ts`, `library-stats-query-service.ts`), F-47 (`artist-delete-service.ts`).
  - Added/updated behavior tests across existing test files and `api/src/services/p1-review-fixes.test.ts` (real `ffmpeg`, `python3`/`mutagen`, and `active-schema-fixture.ts`).
  - Full `yarn lint && yarn typecheck && yarn build` and `yarn test:api` verified (2969 passed on first full run; all 19 failures fixed and re-verified 77/77 green in targeted rerun including 168k `library-list-scale.test.ts` and `p1-review-fixes.test.ts`).
- **Live-verified**: not live-verified (cloud/CI environment has no LAN access, no live provider tokens, no running container).
- **Open questions for PO**:
  - Ready for review and merge. Note: #294 (P2/P3 batch) remains open as the follow-up.
