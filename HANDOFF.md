# Handoff

## State (30 December 2026)
- `main` is 2.71.1. The live server runs 2.71.0 and goes to 2.71.1.
- No unreleased work and no open feature branch.

## Verified on the live server
- 2.67.0: list pages at a deep offset take 1-3 s instead of 5-10 s. The metadata part of an
  artist refresh takes 1-5 minutes, the matching with the services 2-5 minutes.
- 2.69.0: the metadata part of a refresh takes 1-4 seconds, a whole artist 17 seconds to 4.5 minutes.
- The disks are the limit: the processors wait for them about three quarters of the time, mostly
  for small random reads of the database. A pool scrub runs until about 7 January.

## Not verified yet
- 2.68.0: 534 editions that MusicBrainz moved to another album move at the refresh of their artist.
- 2.70.0: the dialog to connect a service was tested with a stubbed TIDAL login, not with real logins.
- 2.71.1: the first curation of an artist stores its plans again, because their fingerprint changed. On a copy
  694 of 700 albums kept their service. Curation with 2.71.0 moved some albums from TIDAL to Deezer
  (17 of Waylon Jennings); curating again moves them back.
- 2.71.0: the first curation of an artist asks Deezer for the quality of every matched album (2-8 seconds
  on a copy for Bastille, Bakermat, Waylon Jennings and Frank Sinatra). Waiting Deezer downloads follow
  their new plan after that curation.
- Whether a YouTube Music login copied from Firefox lasts. One copied from Chrome ended after two hours.

## Live library round
Order: refresh, curate, remove unmonitored and stray files, empty and refill the queue, rename,
convert the remaining ALAC to FLAC, write tags, lyrics, artwork cache. Refresh and downloads are running.
Before 12 January: compare the recycle bin with the library and restore what no service offers any more.
Afterwards: start the stopped server apps, turn the periodic Plex scan on, compare Plex and Jellyfin.

## Open
- Imports are the slowest step of a download (1-8 minutes per album, two at a time). Measured on 2.67.0 for
  8 albums: 5 minutes identity, volume and tags, 3 placing the files, 2 checking them. Storing one song reads
  76 blocks of the database, half of them to keep the indexes of `TrackFiles` up to date. All those indexes are
  used or serve a foreign key, except `idx_provider_items_isrc`, which was not checked further.
- There is no guided first run (folders, service, quality, release types); see `docs/TASKS.md`.
- Lookups by MBID where our integer id is known: see `docs/TASKS.md`.
