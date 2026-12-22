# Discogenius task backlog

Outstanding work only. Shipped history belongs in `CHANGELOG.md`; the long log that stood here until
2.31.0 is in the git history of this file.

Status: pending | in progress | decided | revisit

## Matching and catalogue

- pending: albums credited to "Various Artists" cannot be fetched by monitoring them. Provider matching and curation start from an artist, and refreshing "Various Artists" is refused. Such an album needs matching that starts from the album. Until then Discover shows no monitor button on it.
- Catalog refresh still fail-closed (leave in this backlog; same class as the artwork/`LibraryVideos` guards if they start blocking live artists):
  - Sidecar `canonical_track_mbid` on `MetadataFiles` / `LyricFiles` / `ExtraFiles` for an obsolete track. Detach the MBID (never delete the file) if a live refresh hits this.
  - Owned `TrackFiles` (keep fail-closed: the file is that track).
  - Executing media snapshot, standalone waiting request, claimed download/import plan, conflicting file/track/recording identity, audio/video presentation mismatch. Edition-group UNIQUE collisions already skip that group.
  - Video MediaCover cache folder `Videos/{oldRecordingId}` after a recording merge. DB identity is re-keyed; on-disk proxies stay as orphans until a restart-safe folder rename exists. Do not delete them to finish a merge.

## Manual validation (needs Robert)

- **Spatial audio:** turn Spatial audio ON if Atmos chips are missing on albums with matched Atmos offers, then confirm TIDAL + Apple Atmos on Bastille.
- **Apple Music:** Auth-page wrapper login, then one stereo/hi-res, one Atmos, one standalone video, one album-bundled video.
- **YouTube Music:** browser-header JSON + cookies; one authenticated audio and video download.
- **Deezer:** `arl` cookie; one Streamrip MP3/FLAC download.
- **Amazon Music / Spotify:** Auth shows **Soon**. No live validation until re-enabled.
- pending: video download → import → placement, any provider, end to end.
- pending: unmapped-file / manual import on a real root.
- pending: restart / idempotence of a completed download+import (must be a no-op).
- pending: confirm 2.6.11 embedded-MBID linking on a live root scan (`[DiskScan] Artist …: N files updated`).

## Features and architecture, still open

- pending: medley / multi-recording video UX (one video of several tracks).
- pending: `COALESCE(canonical, provider)` sweep in read services, tag builder, organizer. Provider values are match-time only.
- pending: per-provider high-res artwork master (`getArtworkUrl({size: "max"})`).
- pending: SoundCloud permalink / Auth / diagnostics polish. DRM decrypt stays rejected.
- pending: provider plugin move. `api/src/providers` is a re-export; adapters still live under `services/providers/<id>/`. SoundCloud first if anything moves.
- pending: skip / lazily hydrate release groups excluded by type filters (Servarr-mode cost).
- pending: Housekeeping progress/cancel if large catalogs block user commands too long.
- pending: catalog mode-switch UX (optional "refresh monitored now"). Do not implement flush-on-switch.
- pending: import-list monitor modes (EntireArtist vs SpecificAlbum) and playlist **SYNC**. Decided, not implemented.
- pending: artist-wide coverage before edition pick (recording MBID → ISRC → shape). Per-edition set cover is already in `acquisition-plan-optimizer.ts`.
- pending: Docker image size vs `.ref_lidarr` / `.ref_jellyfin` packaging.
- pending: production service tests that still boot `domain-baseline.ts` move onto `active-schema-fixture.ts`.
- revisit: new-release detection cadence vs folding it into the 24h refresh.
- revisit: followed-artists-import vs Lidarr `ImportListSync` cadence.

## Performance and metadata refresh

- pending: merge remote catalogue discovery with local identities and show progress for queued hydration of unknown album/artist pages. Page opening must not monitor or download implicitly.
- pending: measure broad one/two-character search and cold track-list filters separately from selective album searches.
- pending: profile cold statistics reads and video-update transactions during concurrent catalogue refresh; the scale run still recorded 2.3 s and 6.5 s respectively.
- pending: reproduce artwork-cache temporary-file loss during concurrent metadata refresh.

## UI and terminology pass after runtime stability

- pending: distinguish Running, Waiting, and Waiting to continue. Maintenance
  work can yield its slot without losing progress; a waiting row must not say
  it is currently processing.
- pending: use one status contract across Activity and Queue. Show durable
  completed/total counts, the current artist/album/file, and a percentage only
  when the total is known. Keep these updated through events plus reconciliation;
  show the last confirmed state when no fresh progress is available.
- pending: compare Jellyfin's scheduled-task progress and current-item display.
  Exercise rename, retag, scan, metadata refresh, download and import in both
  desktop and mobile layouts, including yielded work and restart recovery.
- pending: use Streaming services for media sources and provider-specific
  download tools. Explain artwork supplementation separately from canonical
  metadata, rather than describing everything as one provider.
- pending: name the two metadata modes clearly: MusicBrainz metadata through
  Servarr, and the local MusicBrainz database. Show the selected mode and mirror
  freshness. Detailed transport, matching and edition explanations belong in
  help popovers, while useful edition distinctions remain visible.
- pending: audit labels, icons, empty/error states, spacing and overflow menus
  throughout the app. Prefer concise actions and descriptions; keep operational
  detail available without putting implementation terminology in routine flows.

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
- pending: reverify the earlier audio rename conflicts from command 14723.
  Seven destinations are now owned by TrackFiles with matching track, edition
  and stereo quality. Recheck current ownership and physical duplicate witnesses,
  retain sidecar associations and repair the two stale edition tags through retag.
  Edition-MBID folders do not solve two files targeting the same track within the
  same edition. Historical unowned-destination observations are superseded.
- pending: reconcile the nonempty plain Bastille directory, whose music and
  artwork are not tracked under either its container or host path. Preserve
  unknown media until it has been matched or explicitly reviewed.
- pending: retry the 33 sidecars refused by the old rename plan through a fresh
  scoped preview; verify album/edition/recording/track ownership first.
- pending: after the artwork release, run an idempotent tag/artwork verification
  and update only mismatches. Keep Plex presentation acceptance separate from
  command completion and from folder naming.
- pending: make Check Upgrades clearly mean media quality acquisition. Scan
  Folders reconciles disk inventory and sidecars; it does not rewrite all tags
  or replace audio with a higher-quality provider download.

## Managed-library cleanup

Evidence and boundaries: `MANAGED_LIBRARY_CLEANUP.md`.

- requested, October 6: after inventory, identity, duplicate and sidecar handling
  are fixed and validated, run a fresh library-wide rename followed by retag,
  then strict unowned/duplicate cleanup and empty-parent pruning. Verify outcomes
  and no-change repeat previews. This is authorized follow-up work; incomplete
  inventory or a conflicting edition must be resolved before deletion.
- authorized final reconciliation: after identification and validated complete inventory, explicitly dispose of remaining Unmapped media as requested by the active goal, separately from default review-preserving strict cleanup. Verify all surviving files have catalogue/sidecar ownership, then complete library-wide rename/retag acceptance before clearing and resuming downloads.
- pending: automatic canonical identification of media in unknown folders, grouped unmapped album review, exact sidecar ownership and bounded journaled strict cleanup before enabling that policy. An empty mount point must not count as a healthy root.
- pending: after Discogenius reconciliation, snapshot Lidarr and test read-only rescans on Bastille/Bakermat before library-wide edition reassignment.
- pending: audit scan counter accuracy and repeat work. Live command 15214 completed all 518 artists on October 4 at 20:45 UTC (592 indexed, 21,048 updated, none removed). Scheduled follow-up 15496 already reports 9 indexed and 35 updated after 3 artists. Duplicate-extra re-evaluation increments indexed even when an existing row is upserted; distinguish new owned files from reclassification, and verify why file facts change on the repeat before declaring the scan idempotent. The mutation journal is empty and downloads remain paused.
- pending: expose a clear review/replan action for catalog changes blocked by a selected, queued or active acquisition plan. Preserve the standing manual choice and imported file identities; do not silently substitute a provider or delete held assignments. Complete live foundation/library acceptance before resuming downloads or strict cleanup. Bounded failed-refresh retries are part of controlled deployment validation.
- decided, October 7: move toward exclusively disposable 250/500 MediaCover proxies, with full-resolution role-specific assets fetched into tracked library sidecars during download/import. Durable source/revision/sidecar links belong in the DB, not disposable cache markers. Keep retag local-only and source changes as chunked library replacement/embedding work. Add Jellyfin album/artist backdrop/logo/cdart ownership and stable naming before producing those assets. Pending implementation and cache-wipe/source-switch/import acceptance; the live cache has not been erased. Full design and recovery boundaries are in MANAGED_LIBRARY_CLEANUP.md.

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

- Notifications, tags, blocklist/failed releases.
- Per-artist metadata or quality profiles (prefer library-type quality).
- Metadata-consumer profiles beyond MBID tagging and NFO/artwork sidecars.
- Flush SQLite catalog + live-query Postgres only (superseded by replicated-cache behavior).
- Dynamic npm plugin loading per provider.

## Not scheduled

- **UI overhaul: information density and element use.** Learn from Sonarr/Radarr/Lidarr (dense tables, poster/overview/table views, compact status chips, bulk-select editors). Constraint (Robert): the app stays Fluent Design UI; improve within Fluent with as few deviations as possible.
