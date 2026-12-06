# Session Handoff

- **Branch**: `agent/issue-229`, reset onto `main` (`00b9944b`, release 2.30.1). Issue #229 plus the lossless tag-carry fix the PO asked for in the same PR (target 2.30.2).
- **Done**:
  - Lossless → FLAC carry (`carryMediaTags`, `media-tag-io.ts`): the fixed `CARRIED_TAG_PROPERTIES` list is deleted. The source's native tags (MP4 atoms incl. Picard `----:com.apple.iTunes:*` freeform, ID3, APEv2) are read with music-metadata and written under Picard's Vorbis names, multi-values kept. ID3 SYLT is carried as LRC text in preference to USLT. Pictures as before (TagLib, music-metadata for WavPack).
  - The post-conversion retag still rewrites catalog-managed fields (ARTISTS, ALBUMARTISTS, MUSICBRAINZ_RELEASETRACKID, RELEASETYPE) from the catalog; every unmanaged field (RATING, REMIXER, LANGUAGE, LABEL, BARCODE, ORIGINALDATE, ...) survives. Asserted in `lossless-flac-replaygain.test.ts`.
  - `extras/lyrics/lyrics-resolver.ts`: one resolver (synced sidecar/tag → provider → plain sidecar/tag) and `applyLyricSidecar` (save on: write `.lrc`/`.txt`, synced replaces plain; save off: delete both).
  - `TrackLyricsMaterializer` uses it, handles provider-free files from their own tag, and no longer writes sidecars just because `embed_lyrics` is on. The metadata backfill calls it; retag embedding reads the tag too (retag does not write sidecars: it runs under the HDD permit during conversion, so sidecars come from import, backfill and the reconcile).
  - New `ReconcileLyrics` command (daily scheduled, also queued when `save_lyrics` / `embed_lyrics` changes). Resume cursor = `TrackFiles.lyrics_state` (settings key, byte fact, partial index). Pages of 100, yields to pending imports, embeds per album folder via `retagUnderDiskAdmission(onlyTagKeys {lyrics})`.
  - Removed: `saveLyricsFile` (+ its test), the backfill's per-track lyric loop and its provider-free offer join, materializer sidecar helpers.
- **Half-done / not done**: no LRCLIB source and no per-recording `has_lyrics` (plan 3.6, later). `pruneDisabledMetadataFiles` still deletes indexed lyric files for an artist when save is off (kept; the reconcile also removes orphans). The backfill no longer resolves a provider for provider-free TrackFiles through typed matches; such files get lyrics from their own tag/sidecar only.
- **Live-verified**: not live-verified (cloud runner, no LAN).
- **Open questions for PO**:
  - On Primula after deploy: run *Reconcile Lyrics* from System → Tasks and check the description counts, then re-sample the 30 ALAC files (expect a sidecar on each of the 19 with lyrics).
  - Then turn `lossless_storage` back on and spot-check a converted file's tags against its source.
