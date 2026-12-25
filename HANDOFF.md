# Handoff

State of 25 December 2026, 17:30. An agent on Robert's own machine works on this until New Year; it can reach
the live server over SSH. What was built and found: `docs/OVERNIGHT_PROGRESS.md`. How curation chooses:
`docs/CURATION_DEDUPLICATION.md`. Design decisions: `docs/PRODUCT_VISION.md`. Backlog: `docs/TASKS.md`.

## Where it stands

- **Live server (Primula):** 2.46.1. The round over the library is running, see below. **Downloads are paused on
  purpose** and 15 other apps on the server are stopped to free the disks; both have to be put back at the end.
- "Remove unmonitored files" and "Remove stray files" are off. Removed files stay in the recycle bin for 14 days.
- "Store lossless as FLAC" is on and converts what is there. It continues by itself after a restart and waits when less
  than 1,000 GB is free.

## The round over the live library

Robert approved this on 24 December: right folders, right names, right tags, ALAC to FLAC (also for new
Apple Music downloads), curate again, delete the files of what is no longer monitored, delete stray files. A lost
album can be downloaded again; the app and the library as a whole may not be thrown away. In this order:

1. **Running:** refresh of all 611 artists, about 40 an hour (`POST /artist/:mbid/scan` with `{"forceUpdate":false}`). Two were not in
   the queue: Joe Hisaishi and Emil Gilels.
2. Curate everything (`POST /monitoring/curate`), look at the result.
3. Files that are music by somebody else: `GET /retag/derivative-sources` lists them (787 before the round). Remove the
   ones that are wrong **before** step 4, or they are moved into the right albums.
4. "What would be removed" (`GET /monitoring/prune-preview`, downloads paused), compare it with common sense, turn removal
   on. On a copy it was 413 files to delete, 500 to move, 382 to keep. Then the stray files.
5. Empty the queue and fill it again: `POST /queue/prune`, `POST /monitoring/download-missing`. What waits there was chosen by
   the old curation.
6. Rename: preview, look, apply. The same for the tags. Then the artwork cache (about 85 GB is no longer used).
7. Resume downloads (`POST /queue/resume`), start the 15 apps, close #357.

**Space:** about 2.5 TB is free and what is missing was estimated at 3.8 TB before the new curation. The conversion holds
up to 1.7 TB extra for about a month, because the server's snapshots keep the old files.

## Rules

- Never open the live database while the container runs, also not to read; use the app or its API, or a copy.
- Never print, log or commit a password, token or cookie. `config/` stays out of git.
- Robert's music and videos are not test material: work on copies.
- Update by changing only the tag of the image. Never `down -v`. No other settings of the server.
- Clean up on the server what you put there.

**Robert decides:** pressing "Repair" for Plex or Jellyfin, since merged albums are hard to take apart; turning on
Dolby Atmos or music videos on the live server; a key for AcoustID of our own (the built-in one is Lidarr's; it is free at
acoustid.org/new-application); anything that deletes files or data outside the round above.
