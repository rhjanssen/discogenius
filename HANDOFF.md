# Handoff

## State (30 December 2026)
- `main` is 2.68.1. The live server runs 2.67.0 until 2.68.1 is rolled out; 2.68.0 is skipped there.
- No unreleased work and no open feature branch.

## Verified on the live server
- 2.67.0: list pages at a deep offset take 1-3 s instead of 5-10 s. The metadata part of an
  artist refresh takes 1-5 minutes, the matching with the services 2-5 minutes.
- The disks are the limit: the processors wait for them about three quarters of the time, mostly
  for small random reads of the database. A pool scrub runs until about 7 January.

## Not verified yet
- 2.68.0: the second refresh of an artist should be the fast one, because the first one stores the
  new hashes. 534 editions that MusicBrainz moved to another album move at the refresh of their artist.
- 2.68.1: Deezer albums that are stored as FLAC but exist as MP3 only get their real quality at the
  first refused download.
- Whether a YouTube Music login copied from Firefox lasts. One copied from Chrome ended after two hours.

## Live library round
Order: refresh, curate, remove unmonitored and stray files, empty and refill the queue, rename,
convert the remaining ALAC to FLAC, write tags, lyrics, artwork cache. Refresh and downloads are running.
Before 12 January: compare the recycle bin with the library and restore what no service offers any more.
Afterwards: start the stopped server apps, turn the periodic Plex scan on, compare Plex and Jellyfin.

## Open
- Imports are the slowest step of a download (1-8 minutes per album, two at a time).
- The dialog to connect a service still mixes first setup and settings (`Auth.tsx`).
- Lookups by MBID where our integer id is known: see `docs/TASKS.md`.
