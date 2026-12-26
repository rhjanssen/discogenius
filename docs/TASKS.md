# Discogenius task backlog

Outstanding work only. Shipped history belongs in `CHANGELOG.md`; the long log that stood here until
2.31.0 is in the git history of this file.

Status: pending | in progress | decided | revisit

## Matching and catalogue

- An edition that a refresh leaves alone (a file, download or waiting request holds a track that MusicBrainz removed)
  is only named in the log. Persist and surface a deferred-refresh notice on the album page if it lasts.
- Video MediaCover cache folder `Videos/{oldRecordingId}` after a recording merge. DB identity is re-keyed; on-disk
  proxies stay as orphans until a restart-safe folder rename exists. Do not delete them to finish a merge.
- pending: verify `COALESCE(canonical, provider)` leaks remaining outside audio/video tag builders (read services,
  organizer). Tag builders (`audio-tag-service.ts`, `video-tag-service.ts`) were swept on `fix/after-2.49.0`.

## Manual validation (needs Robert)

- **Spatial audio:** turn Spatial audio ON if Atmos chips are missing on albums with matched Atmos offers, then confirm TIDAL + Apple Atmos on Bastille.
- **Apple Music:** Auth-page wrapper login, then one stereo/hi-res, one Atmos, one standalone video, one album-bundled video.
- **YouTube Music:** browser-header JSON + cookies; one authenticated audio and video download.
- **Deezer:** `arl` cookie; one Streamrip MP3/FLAC download.
- pending: video download → import → placement, any provider, end to end.
- pending: unmapped-file / manual import on a real root.
- pending: restart / idempotence of a completed download+import (must be a no-op).
- pending: live-verify Wave 4 rejected-offers disclosure and Wave 1–3 performance fixes on Bastille and Bakermat after deploying `fix/after-2.49.0`.

## Features and architecture, still open

- pending: after the live check of "Compare" in Media servers, run it by itself after a large import, and offer
  "Repair" from the notification.
- pending: the artist background for Plex. It is said to read `artist-background.jpg`; not confirmed, so not written.
- later, 3.x: player, one file per recording, OpenSubsonic, apps (ADR-22 in `PRODUCT_VISION.md`).
- pending: refresh the artist in Plex after a new music video (ADR-6 in `PRODUCT_VISION.md`). Needs a real server.
- pending: medley / multi-recording video UX (one video of several tracks).
- pending: per-provider high-res artwork master (`getArtworkUrl({size: "max"})`).
- pending: SoundCloud permalink / Auth / diagnostics polish. DRM decrypt stays rejected.
- pending: Housekeeping progress/cancel if large catalogs block user commands too long.
- pending: catalog mode-switch UX (optional "refresh monitored now"). Do not implement flush-on-switch.
- pending: artist-wide coverage before edition pick (recording MBID → ISRC → shape). Per-edition set cover is already in `acquisition-plan-optimizer.ts`.
- pending: Docker image size vs `.ref_lidarr` / `.ref_jellyfin` packaging.
- revisit: new-release detection cadence vs folding it into the 24h refresh.
- revisit: followed-artists-import vs Lidarr `ImportListSync` cadence.

## Performance and metadata refresh

- pending: measure broad one/two-character search and cold track-list filters separately from selective album searches.
- pending: profile cold statistics reads and video-update transactions during concurrent catalogue refresh after the
  Wave 2–4 read-worker and query fixes land on Primula.

## Artwork storage and embedding acceptance

- in progress: restore the configured embedded-art resolution and impose a
  separate byte budget for JPEG derivatives across FLAC, MP3, M4A and Xiph.
  Preserve original sidecars. Verify decoded audio, tags and repeat comparisons.
- pending: reconcile remaining imported-cache masters with tracked library
  sidecars after rename, verifying exact content and ownership before removing
  duplicate originals. Ordinary scans must remain no-ops for unchanged files.
- decided: catalog browsing retains only 250/500 proxies. Selected full-quality
  artwork is fetched or migrated into a tracked library sidecar. Finish legacy
  source/link migration and validate source switching across all roles and embeds.
- pending: expose cache usage by originals, proxies, database and backups, and
  define retention for unimported artwork. Do not treat archival library covers
  as disposable cache files.

## Live library readiness and conflict review

- pending: add a conflict-review workflow showing source and destination,
  canonical edition/track identities, current tracking ownership and technical
  quality. Preview a safe association correction or an explicit keep/replace
  choice; never hide an identity collision with an arbitrary suffix.
- pending: reconcile the nonempty plain Bastille directory, whose music and
  artwork are not tracked under either its container or host path. Preserve
  unknown media until it has been matched or explicitly reviewed.
- pending: after the artwork release, run an idempotent tag/artwork verification
  and update only mismatches. Keep Plex presentation acceptance separate from
  command completion and from folder naming.
- pending: make Check Upgrades clearly mean media quality acquisition. Scan
  Folders reconciles disk inventory and sidecars; it does not rewrite all tags
  or replace audio with a higher-quality provider download.

## Managed-library cleanup

Evidence and boundaries: `MANAGED_LIBRARY_CLEANUP.md`.

- pending: automatic canonical identification of media in unknown folders, grouped unmapped album review, exact sidecar ownership and bounded journaled strict cleanup before enabling that policy. An empty mount point must not count as a healthy root.
- pending: after Discogenius reconciliation, snapshot Lidarr and test read-only rescans on Bastille/Bakermat before library-wide edition reassignment.
- pending: expose a clear review/replan action for catalog changes blocked by a selected, queued or active acquisition plan. Preserve the standing manual choice and imported file identities; do not silently substitute a provider or delete held assignments.

## 3.0.0: later GitHub prune

Not 2.12.0. After the model is stable, replace the public history with a clean initial commit. No compatibility migrations, no dual writers, no leftover `Artists` / slot / `ProviderItemMatches` names in the tree. Until then, do not pretend the repo is already that commit.

### Runtime and file safety gates

The measured ownership problems and remaining acceptance gates are in
`RUNTIME_FOUNDATION_REVIEW.md`. Complete these before the 3.0 history prune:

- pending: atomic replacement for embedded metadata writes and journal coverage
  for new sidecar copies; test process crashes separately from power loss.
- pending: bounded MoveArtist and new-artist discovery; split very large artist
  reconciliation further if measured import waiting time requires it.
- pending: separate provider-edition matching preparation from persistence and
  move first-read ranking initialization into queued work.
- pending: representative mixed acquisition/import/retag/scan observation across
  enabled providers, including partial failures and exact file identity.
- pending: verify selected artwork source changes across originals, proxies,
  sidecars and embedded covers, then validate media-server presentation.
- pending: compare a typed dedicated writer with the bounded fair-mutex design
  on measured workloads before changing runtimes or database engines.

## Decisions worth keeping

- TypeScript stack. Do not port to .NET.
- Keep the `TrackFiles` table name (playable audio/video). Sidecars stay in their own tables.
- No multi-user / roles. Auth is the app/session gate.
- Three library roots by default (stereo, spatial, video). Spatial never fills stereo.
- Albums in the UI are release groups. Editions are coverage and folders.
- Schema 41 is the catalogue-model *name*. Production `createBaselineSchemaV41()` opens as `user_version` 46 (artist identity). There are no compatibility migrations. The CORE contract is `api/src/database/schema/domain-baseline.ts`; it is not what `initDatabase()` builds.

## Deprioritized

- Tags, blocklist/failed releases.
- Per-artist metadata or quality profiles (prefer library-type quality).
- Metadata-consumer profiles beyond MBID tagging and NFO/artwork sidecars.
- Flush SQLite catalog + live-query Postgres only (superseded by replicated-cache behavior).
- Dynamic npm plugin loading per provider.

## Not scheduled

- **UI overhaul: information density and element use.** Learn from Sonarr/Radarr/Lidarr (dense tables, poster/overview/table views, compact status chips, bulk-select editors). Constraint (Robert): the app stays Fluent Design UI; improve within Fluent with as few deviations as possible.
