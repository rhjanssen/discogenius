# Discogenius task backlog

Outstanding work only. Shipped history belongs in `CHANGELOG.md`; the long log that stood here until
2.31.0 is in the git history of this file.

Status: pending | in progress | decided | revisit

## Matching and catalogue

- decided (31 December): a complete album in lossy quality goes before a lossless one that misses a song (43 of 4,997
  editions of the live library), and "prefer explicit" keeps deciding before quality (8 of 4,997). Both rules do what they
  say, and an exception would cost more than it brings.
- decided (31 December): an extra round that exchanges chosen editions for cheaper ones brought nothing over 95
  artists (62,864 tracks without it, 62,876 with it). The choice of editions stays as it is.
- decided (31 December): names that mention another version (live, mono, mix) than the song they are linked to need no tool.
  Of 207,492 files 224 differ, nearly all in spelling; in 22 the edition has both versions, and 19 of those have exactly the
  length of the song they are linked to, so only the old name was wrong. Three hold another song ("King Creole (alternate)",
  "Charly (Trip Into Drum and Bass version)", "Bald Headed Woman (mono US mix)"): the upgrade check replaces such a file
  when a service has the right one.

- pending: check the whole library once, after the first big download, because older versions linked files wrongly. Not a
  function of the app: the daily replay of the matches and the upgrade check already replace a file whose source turns out to be
  another song. What they cannot see is a file that is not what its source says. Measured on a copy of 31 December: of
  207,514 files 41 have no source, 922 differ more than 5 s from the length their service gives, and 1,825 more than 10 s
  from the catalogue; about 2,600 files together (1.2%). Only those need a fingerprint and an AcoustID lookup, slowly and
  with a key of our own (the built-in one is Lidarr's). Fingerprinting everything would read some 2 TB from the disks.

## Manual validation (needs Robert)

- **Spatial audio:** turn Spatial audio ON if Atmos chips are missing on albums with matched Atmos offers, then confirm TIDAL + Apple Atmos on Bastille.
- **Apple Music:** Auth-page wrapper login, then one stereo/hi-res, one Atmos, one standalone video, one album-bundled video.
- **YouTube Music:** browser-header JSON + cookies; one authenticated audio and video download.
- **Deezer:** `arl` cookie; one Streamrip MP3/FLAC download.
- pending: video download → import → placement, any provider, end to end.
- pending: unmapped-file / manual import on a real root.
- done (2.64.0): the app killed at random moments during download, import, rename, retag and conversion; see PR #510.
- pending: live-verify Wave 4 rejected-offers disclosure and Wave 1–3 performance fixes on Bastille and Bakermat after deploying `fix/after-2.49.0`.

## Features and architecture, still open

- pending: after the live check of "Compare" in Media servers, run it by itself after a large import, and offer
  "Repair" from the notification.
- pending: the artist background for Plex. It is said to read `artist-background.jpg`; not confirmed, so not written.
- later, 3.x: player, one file per recording, OpenSubsonic, apps (ADR-22 in `PRODUCT_VISION.md`).
- pending: live-verify Plex artist refresh after a new music video (ADR-6 in `PRODUCT_VISION.md`) on a real server.
- pending: a YouTube Music login that lasts. Chrome on Windows ties the Google login to the computer, so a copied
  one ends within hours; one from Firefox is not tied, how long it lasts is not measured. The TV login of
  ytmusicapi is broken since 2025; watch https://github.com/sigma67/ytmusicapi/pull/1039. It would cover search and
  playlists, not downloads: yt-dlp dropped OAuth.
- pending: auto-download for the lists Discogenius makes itself (Discover weekly, Popular this week), as Aurral's flows do.
  They have MusicBrainz ids, but no service whose track can be asked for.
- pending: medley / multi-recording video UX (one video of several tracks).
- pending: per-provider high-res artwork master (`getArtworkUrl({size: "max"})`).
- pending: SoundCloud permalink / Auth / diagnostics polish. DRM decrypt stays rejected.
- pending: artist-wide coverage before edition pick (recording MBID → ISRC → shape). Per-edition set cover is already in `acquisition-plan-optimizer.ts`.
- pending: Docker image size vs `.ref_lidarr` / `.ref_jellyfin` packaging.
- revisit: new-release detection cadence vs folding it into the 24h refresh.
- revisit: followed-artists-import vs Lidarr `ImportListSync` cadence.

## Performance and metadata refresh

- pending: measure broad one/two-character search and cold track-list filters separately from selective album searches.
- pending: profile cold statistics reads and video-update transactions during concurrent catalogue refresh after the
  Wave 2–4 read-worker and query fixes land on Primula.
- Look up catalogue rows by our own integer id where it is known, not by MBID: rows with nearby ids
  are on the same disk pages. Still by `release_mbid`: `catalog-track-reconciliation.ts`,
  `album-organize.ts`, `audio-tag-service.ts`, `library-scan-metadata-match.ts`,
  `musicbrainz-release-group-read-service.ts`, `release-track-replacement.ts`, `organizer.ts`,
  `metadata-files.ts`, `refresh-artist-service.ts`, `download-queue-query-service.ts`.

## Artwork storage and embedding acceptance

- pending: reconcile remaining imported-cache masters with tracked library
  sidecars after rename, verifying exact content and ownership before removing
  duplicate originals. Ordinary scans must remain no-ops for unchanged files.
- decided: catalog browsing retains only 250/500 proxies. Selected full-quality
  artwork is fetched or migrated into a tracked library sidecar. Finish legacy
  source/link migration and validate source switching across all roles and embeds.
- pending: define retention for unimported artwork cache (storage breakdown by originals, proxies, database, and backups shipped in 2.51.0). Do not treat archival library covers as disposable cache files.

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

## Managed-library cleanup
- decided (31 December): files of artists who are not followed stay, also when a monitored edition has the same music.

Evidence and boundaries: `MANAGED_LIBRARY_CLEANUP.md`.

- pending: automatic canonical identification of media in unknown folders, grouped unmapped album review, exact sidecar ownership and bounded journaled strict cleanup before enabling that policy. An empty mount point must not count as a healthy root.
- pending: after Discogenius reconciliation, snapshot Lidarr and test read-only rescans on Bastille/Bakermat before library-wide edition reassignment.

## 3.0.0: later GitHub prune

Not 2.12.0. After the model is stable, replace the public history with a clean initial commit. No compatibility migrations, no dual writers, no leftover `Artists` / slot / `ProviderItemMatches` names in the tree. Until then, do not pretend the repo is already that commit.

### Runtime and file safety gates

The measured ownership problems and remaining acceptance gates are in
`RUNTIME_FOUNDATION_REVIEW.md`. Complete these before the 3.0 history prune:

- pending: journal coverage for new sidecar copies (atomic temp+fsync+rename for
  embedded metadata, artwork, and sidecar writes shipped in 2.51.0); test
  process crashes separately from power loss.
- pending: bounded new-artist discovery (`MoveArtist` chunked/async path shipped
  in 2.51.0); split very large artist reconciliation further if measured import
  waiting time requires it.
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
