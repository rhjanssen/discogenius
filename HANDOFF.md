# Handoff

State of 25 December 2026, 1:15. An agent on Robert's own machine works on this until New Year; it can reach
the live server over SSH. What was built and found: `docs/OVERNIGHT_PROGRESS.md`. Design decisions:
`docs/PRODUCT_VISION.md`. Backlog: `docs/TASKS.md`.

## Where it stands

- **Live server (Primula):** 2.40.0, going to 2.41.0. A refresh of all artists is running, about 100 seconds each.
  "Remove unmonitored files" is off, removed files stay in the recycle bin for 14 days. The queue holds about
  7,000 albums.
- **Tried for real** on test copies: downloads from TIDAL, Deezer, Apple Music and YouTube Music; Dolby Atmos and
  music videos next to stereo, in one shared folder and in separate ones, and the switch between the two; renaming,
  retagging and ALAC to FLAC on 704 files of three artists (sound identical, a second preview is empty).

## Next: one round over the live library

Robert approved this on 24 December: right folders, right names, right tags, ALAC to FLAC (also for new
Apple Music downloads), curate again, delete the files of what is no longer monitored, delete stray files. A lost
album can be downloaded again; the app and the library as a whole may not be thrown away. In this order:

1. Update to 2.41.0: pin the tag, change nothing else in the compose file, never `down -v`.
2. Let the refresh of every artist finish (`POST /api/v1/monitoring/check` starts it). Without it the tags miss
   credits. Artists refreshed before 2.41.0 have not been looked up by barcode; that finds many more albums at TIDAL
   and Apple Music, so curate after it.
3. Curate, look at "What would be removed" (`GET /api/v1/monitoring/prune-preview`; more than 15 minutes with
   downloads running, so pause them), compare it with common sense, then turn removal on. Then the stray files.
4. Preview the renaming, look at it, apply. The same for the tags.
5. Quality setting `lossless_storage: flac`. That also converts what is there: 39,774 files, 1.7 TB, days. It can
   be interrupted. **Not before 2.41.0**: older versions lose 0.1 second for each packet of Apple's that has no end
   marker.
6. The artwork cache (about 85 GB of it is no longer used).

## Rules

- Never open the live database while the container runs, also not to read; use the app or its API, or a copy.
- Never print, log or commit a password, token or cookie. `config/` stays out of git.
- Robert's music and videos are not test material: work on copies.
- Clean up on the server what you put there.

**Robert decides:** pressing "Repair" for Plex or Jellyfin, since merged albums are hard to take apart; turning on
Dolby Atmos or music videos on the live server; anything that deletes files or data outside the round above.
