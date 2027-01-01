# Handoff

What changed per version is in `CHANGELOG.md`; the backlog is `docs/TASKS.md`. This note says where things stand.

## State (1 January 2027)
- Branch `agent/next` holds `main` plus this note. Nothing is half done in the code.
- 2.74.6 is live since 1 January 11:03 (no snapshot left). The server keeps 2.74.6 and the previous version 2.74.5 as images.
- **Robert, 1 January: pause until the albums are downloaded.** Then process and check everything (below). The live server downloads and
  imports by itself meanwhile.
- 585 of 610 artists, 14,063 of 22,839 albums and 218,085 of 316,223 songs were there at 11:06, with 7,828 downloads queued. At 650 songs
  per hour (measured over the last ten hours) that takes until about 7 January.

## Live library round
Done: refresh, curation of all artists, removal of unmonitored and stray files switched on, queue rebuilt.

Goes on by itself, in this order:
1. Missing downloads.
2. `CheckUpgrades` skips itself until no missing download waits. It then replaces 103 files that hold another song and 75 that are cut off.
   Check afterwards that they are gone.
3. Queued: rename (62985), ALAC to FLAC (59644), ReplayGain (59769), lyrics (59991).

To do by hand:
- **Before 11 January:** compare the recycle bin (`/library/stereo-music/.discogenius-recycle`, one folder per day) with the library and
  restore what no service offers any more. Robert keeps it at 14 days. The folder of 27 December (over 15,000 files) goes on 11 January,
  that of 29 December (the files that were moved too coarsely) on 13 January.
- After the rename and the conversion: `POST /api/v1/retag/library`, once. It also repairs the labels and covers of older hybrid albums.
- Then: start the server apps that were stopped for the round, turn the periodic Plex scan on, compare Plex and Jellyfin and repair.
- Then the one-off check of the whole library (plan in `docs/TASKS.md`).

## Worth knowing
- **The disks are the limit, not the app.** Threads stand still for the disk 86-97% of the time; one random block takes about 100 ms. The ZFS
  read cache falls from 10 to 2-5 GB some 40 times in 6 hours while memory is free; that is ZFS on Linux, and Robert wants no changed
  system settings. An SSD for the app data solves it, and he plans one. A pool scrub runs until about 7 January.
- The inventory at the end of a rescan checked 5,100 files per minute in the first minutes on 2.74.5, against about 1,000 before. It lists
  lyrics and covers too.
- Helper scripts for tests in WSL and for a rollout are in `C:/Users/Robert/Documents/discogenius-test/tools` on Robert's laptop
  (`t.sh`, `all4.sh`, `roll2.sh RUN OLD NEW`). They use the worktree `dg-work` and `~/dg-fix`. The database copies are deleted; make a new one from the app's own
  backup when a measurement needs it, never by opening the live file.
- The internet line is full while albums download (12.3 MB/s). More downloads side by side would not help.
- Ogg and Opus are tagged by Mutagen only: node-taglib-sharp 6.0.3 never renumbers the pages (an inverted check in
  `OggPage.overwriteSequenceNumbers`). Every reader goes through `readMediaMetadata`. The files that older versions had left with a gap in
  their page numbers were renumbered by hand on 31 December: 7,444 repaired, 1,046 were right, none failed. Six were compared before and
  after: the decoded sound, size and date were the same.
- 3,017 files stand on 430 editions that are not monitored. 2,046 belong to artists who are not followed and 685 hold music that no
  monitored edition has: those stay. The others wait for a download.
- A YouTube Music login copied from Chrome ended after two hours. Whether one from Firefox lasts is not known.
- "Album metadata refresh failed … AcquisitionPlanInUseError" during an import is an expected deferral. `[write-profile]` and "hold budget
  exceeded" are timings, not errors.

- `CleanupLibrary` (63774) ended as failed: the one stray file of the last scan had changed since. The next scan lists it again if it is still there.
- The next scan removes the folders of Brahms, Britten, Стравинский and Чайковский that hold only a cover; then close #357.

## Not verified
- The levels of a followed playlist ran with a real list on a copy, up to the queue. The live library follows no playlist yet.
- The dialog to connect a service was tested with a stubbed login.
- That the moves of 534 editions that MusicBrainz put under another album are all done (they happen at the refresh of their artist).

## Open
- Storing one song reads 76 blocks of the database, half of them for the indexes of `TrackFiles`. All are used or serve a foreign key,
  except `idx_provider_items_isrc`, which was not checked further.
- Lookups by MBID where our integer id is known: see `docs/TASKS.md`.
- From here on: fewer and larger releases, and the design as a whole instead of small repairs (Robert, 31 December). His list for after the big
  download and for 3.0 is in `docs/TASKS.md`. Pruning the git history needs his explicit go.
