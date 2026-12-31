# Handoff

## State (31 December 2026)
- 2.74.3: a `DownloadQueue` row with a plan no longer stores `trackOffers` and `downloadState` (11.5 KB per row, now 0.5 KB); the claim
  already rebuilt the command from the plan. The queue and Wanted select ids first and read the details in parts, like the albums.
  On a copy a queue page reads 300 database pages instead of 776. Six page threads instead of three: on the live pool one random
  block took 201-238 ms one by one, 112-131 ms with three readers and 39-72 ms with six. In a test the three extra threads cost about
  400 MB of memory at most. Rows from before keep their old copy until they leave the queue.
- 2.74.3 is live since 31 December 20:34. First opening of a page nobody opened before, ten minutes later with the rescan, "Apply
  metadata settings", downloads and imports running: queue 1.8-2.3 s (15-24 before), albums 4.7-5.1 s (12-14), artists 0.9-2.3 s,
  Wanted 4.2-10.8 s (3.5-29). Refilling the queue was not needed. The song list by popularity still takes 10-14 s at a deep
  position: choosing the page reads 13 blocks, but its 50 songs come from 50 albums all over the disk (about 1,100 blocks).
  The app uses 1.8 GB with six page threads.
- 2.74.4 is live since 31 December 22:14. Opus files tagged by earlier versions can have a gap in their page numbers (7,237 Opus
  files in 808 album folders on the morning of 31 December). They are checked and renumbered by hand with Mutagen, not by the app.
  2.74.5: an address of Plex or Jellyfin without `http://` in front works, and the inventory
  after a rescan leaves complete rows of covers and lyrics alone (612 instead of 1,240 blocks of 128 kB for 45 album folders).
- 2.74.4: the library totals rest ten times as long as a count takes (a count of 25-85 s started again every
  five minutes while somebody had the library open), and failed animated covers and NFO files are logged with their cause.
  The watchdog stops only the import that hangs (`runWatchdogOnce`, `requeueInterruptedImport`); it used to restart every download,
  ten times in the week before 31 December. An import whose worker dies waits to be imported again, at most
  `IMPORT_REPARK_MAX_ATTEMPTS` times. Switching off one edition answers `{ availability, removedFiles, recycleBinDays }`.
  Ogg and Opus are tagged by Mutagen only: node-taglib-sharp 6.0.3 never renumbers the pages after the tags (an inverted check in
  `OggPage.overwriteSequenceNumbers`) and leaves out the closing zero of tags whose length is a multiple of 255. Every reader goes
  through `readMediaMetadata`, because music-metadata stops after twelve Ogg pages. Writing a file also repairs its page numbers.
- Issue 357: the four artist folders with only a `cover.jpg` (Brahms, Britten, Stravinsky and Tchaikovsky in their old spelling) are
  leftovers. The rescan that runs since 31 December lists them and `CleanupLibrary` removes them after it; check that, then close it.
- 2.74.2 is live since 31 December 18:50. Between 18:59 and 19:26 the rescan did 359 artists per hour (134 in the half hour before the
  update) and "Apply metadata settings" 173 (116 before). The checks of files are six times faster; the rest of that work is in the database.
- The files that hold another song (103) or are cut off (75 left) are replaced by `CheckUpgrades`, which skips itself while missing
  downloads wait: 9,508 albums on 31 December 19:13, about five days at 78 albums per hour. Check afterwards that they are gone.
- 2.74.2: `readFoldersAhead` lists the folders of an artist before a rescan or `ConfigPrune` checks the files one by one.
  Measured read-only on the live pool with files that were not in the cache: 124 ms per file one by one (871 files),
  31 ms with 8 files at once, 47 ms after listing the folders, 19 ms after listing 8 folders at once (763 files).
- 2.74.1 is live since 31 December 17:26. The new index took about a minute at the first start. In the first 30 minutes 39 albums were
  imported in 37 s in the middle (83 s before) and nearly all without waiting for a turn (5 to 7 minutes before). The number of albums per
  hour rose only by about a fifth: the disks are the limit now, 62-75% busy with everything at once.
- 2.74.1: imports run on their own command workers. They ran on the thread of the download worker, together, although the
  documents said otherwise, so one slow read of the database stopped both imports and every download. The task workers
  no longer keep one free for them. Library-wide tasks survive a restart and the FLAC conversion makes way for lyrics and ReplayGain.
- Measured on the live server on 31 December, 16:25-16:35, by sampling what each thread waits for: the task workers and the
  download thread stood still for the disk 86-97% of the time and used 1-9% of a processor. 73% of that was single reads of the
  database, most of all the indexes on MusicBrainz ids, at about 100 ms each; for the download thread a quarter was
  syncing files. The ZFS read cache falls from about 10 to 2-5 GB in one go, some 40 times in 6 hours, while gigabytes of
  memory are free: Linux reclaims, and ZFS gives up far more than asked. The app itself used at most 2 GB. Which program
  sets it off is not known (OpenCloud is at 4.4 of its 4.7 GB). A cache of the app's own (`mmap_size`, at most 2 GB in this
  SQLite) would have caught 34% of those reads; not done, an SSD solves all of it.
- 2.74.0: settings apply to the existing library (`POST /retag/library`, `POST /mediaFile/rename/library`, one artist per
  turn), `ConfigPrune` and the scan with `addNewArtists` no longer run alone (one import of a box set of an hour held up
  every other task on the live server), artists sort by size, artwork cache clean-up is gone. Of 198,175 files on a copy of
  31 December 6,675 stood in the folder of another edition than the followed one: new moves are finished, about 4,000 old
  ones are put right by the library-wide rename.
- Imports are the limit on the live server since downloads are limited per service: over 91 albums an import took 62 s in the
  middle and 246 s for the slowest tenth, with two at a time. Writing longer tags moved the sound within the file; since
  2.74.0 that is one copy. Measure again with `phaseTimings` in `/history/activity`, then decide about more imports at once.
- 2.73.0 is live since 31 December 14:17. A followed playlist downloads nothing, its tracks, the albums they are on, or everything by
  the artists; the lists Discogenius makes itself can too (their unknown songs go through `FindTrack`). Download limits are per
  service only. Album cards count the songs you have of an album that is not monitored.
- From here on: fewer and larger releases, and the design as a whole instead of small repairs (Robert, 31 December). His list
  for after the big download, and for 3.0, is in `docs/TASKS.md`.
- 2.72.6 is live since 31 December 12:46: an import files a song under the edition its download names, also when the service's track
  belongs to another followed edition of that album. On a copy of 31 December 229 followed editions with 2,787 missing songs
  share a source with a sibling, so could be hit. Curation credits a source that is far from the wanted length with the
  recording it really is: for 95 artists 13 editions and 337 tracks less.
- 2.72.5: recordings with one ISRC and one length are the same song when only "extended", "edit" or
  "single version" differs. For 95 artists of the live library that is 15 editions and 191 tracks less. Editions that do not
  fit on the album page go into a menu. The check of the Apple Music wrapper no longer fails because the app waited for the disk.
- 2.72.4: a source that is gone queues a curation of the artists who used it (`curateArtistsUsingOffer`)
  and no longer marks every plan of the library as outdated. Only a change of services or their order still does that.
  Matcher version 7: an ISRC that MusicBrainz lists under another song no longer decides. After the update every stored
  link is decided again once (144,160 provider releases, 15 minutes on a laptop, longer on hard disks). Whole run on a copy of
  31 December: 278,229 of 278,542 planned songs stay covered, 105 of 23,851 plans cover fewer songs, 47 more, 18 plans end,
  none stays outdated. About 58,000 of 1,386,219 links end, nearly all because the release has the barcode of a sibling
  edition. Releases with the edition's own barcode are matched by length when titles miss their version (`sameProduct`).
- 2.72.3: SQLite gets fixed statistics for acquisition plans, so a curation no longer reads the plans
  of the whole library per artist (Elton John: 32,842 to 13,372 pages for choosing editions, the same choice for 13 artists),
  and two reads of the download queue use only an index.
- 2.72.2: steps that kept the one database writer busy while they read a slow disk (plans during a
  curation, up to 35 s; deleting from a page; the rebind after a scan) read first or make room, and a curation that gets
  on is not stopped by restarts.
- 2.72.1: the import refuses a FLAC that was cut off between two frames, which decodes without
  an error, and extras after an import skip files that left meanwhile.
- 2.72.0: a start page for an empty library, and the reads of album, artist, song and video
  pages run on the read threads. GitHub now runs all 103 browser tests instead of a small set.

## Verified on the live server
- 31 December, 13:20: the second library-wide curation (command 62563) is done for all 610 artists. 22,963 albums and 324,651 songs
  are wanted; 13,142 albums and 206,869 songs are there. The search for what is missing fills the queue after it.
- New releases come in by themselves: of the 60 monitored releases of followed artists since 25 November, 58 had files on the
  morning of 31 December.
- 31 December, 12:20: downloads use about half of the internet line (5.5 of 12.3 MB/s over a minute), 100 albums in 170 minutes.
  5,614 of the 6,887 waiting albums come from TIDAL, which runs two albums side by side. In bursts it fills the line; between them
  storing and importing wait for the disks, which also serve the curation, the matcher replay and the conversion to FLAC. Those
  end: a curation without changes writes no row (4 artists on a copy, three rounds), and an import writes a file once. Measure
  again when they are done, before allowing more downloads side by side.
- 2.67.0: list pages at a deep offset take 1-3 s instead of 5-10 s. The metadata part of an
  artist refresh takes 1-5 minutes, the matching with the services 2-5 minutes.
- 2.69.0: the metadata part of a refresh takes 1-4 seconds, a whole artist 17 seconds to 4.5 minutes.
- 2.71.1: curating Waylon Jennings put the 17 albums back on TIDAL that 2.71.0 had moved to Deezer. The other
  58 of his 75 plans stayed as they were.
- The disks are the limit: the processors wait for them about three quarters of the time, mostly
  for small random reads of the database. The pool scrub was paused on 31 December from 06:01 to 13:21, with
  Robert's approval, and runs again (34.49%, about a week to go). Pausing halved the megabytes read, but the disks
  stayed 72-83% busy (about 120 random reads per second each) and pages were not clearly faster. An SSD for the app data, which
  Robert plans, is what would help.
- 2.72.2: with the scrub paused the app read 3.6 MB/s from the disks instead of 53 (one sample of 45 s each) and the disks were
  49-68% busy. A page of the queue took 0.4 to 0.9 s. The app has no memory limit (1.2 GB in use); more memory would not help,
  because free memory is already the ZFS cache of the same database file.

- 2.71.2: 29 lossless files that a compressed download had replaced are back from the recycle bin. Put back beside the
  compressed file, that one deleted with `DELETE /api/v1/trackfile/:id`, then a scan of the artist links the original.
  All nine artists are scanned: 28 are linked, "Guitar Man" is unmapped because its sound is another recording. 9 songs that
  came from an unmonitored album should move to the monitored one at the next curation.
- Removals by curation and clean-up, 29 to 31 December, checked with the app's own rule for the same music: of 2,305 songs
  1,756 still have a file of the same recording, 420 of the same music, 96 are wanted, and of the other 33 all but five
  (four club mixes on a Boney M. album from YouTube, one intro of a David Guetta mix) are there in another mix or edition.
- 3,017 files stand on 430 editions that are not monitored. 2,046 belong to artists who are not followed, whose files stay.
  685 hold music that no monitored edition has, and stay. The other files of followed artists wait for a download to end.
- 2.72.4 is live since 31 December 09:53. Healthy, no snapshot left, twelve downloads completed in the first minutes. With
  curation and downloads running, the first page of queue, artists and albums takes 2-25 ms when warm (6.4 s for the queue
  just after the start). The second library-wide curation (command 62563) went on after the restart: 254 of 610 at 10:37.
- 2.72.3: the curation of all 610 artists (command 62182) ended on 31 December at 07:59. On the busy server it did 28
  artists in 8 minutes instead of 17 in 21, though artists differ in size.
- Cut-off files: the TIDAL downloader of about 20 October to 11 November stored FLAC files that stop halfway, a few
  even hold an HTML error page. The import did not notice until 2.72.1. Reading the last 128 kB of a FLAC finds suspects;
  playing each one fully proves it (2 of 51 suspects were fine). 181 proven files went to the recycle bin with
  `DELETE /api/v1/trackfile/:id` and are wanted again. None of 3,678 newer files is cut off. The whole bad period has been
  read (8 parts), so this check is finished.
- Every file against the length its service lists (207,450 files, on a copy of 31 December): 83 are shorter than both the
  service and MusicBrainz say. Seven were clips of 15 seconds from Apple Music (Bruckner's Seventh, Rush, Armin van Buuren) and
  went to the recycle bin. The other 76 are mostly short edits that YouTube Music delivered for a 12" version; they stay until
  the search for better versions replaces them. The import refuses such files since 30 December.
- 103 files hold another song than their track. The wrong links behind them are repaired by matcher version 7.
- 2.72.0: while an artist page waited 21 s for the disk, `queue/status` and `stats` answered in 0.2-0.5 s.

- The internet line sets the pace of the downloads: 12.3 MB/s, which is 100 Mbit/s, for minutes on end, and what comes in
  is stored without waste. 6,803 albums were queued on 31 December, about 3.4 TB, with 7.8 TB free: at least four days.

## Not verified yet
- 2.73.0: the playlist levels ran with a real Deezer list and with Popular this week on a copy, up to the queue; the live library
  follows no playlist yet, so no download came from one.
- 2.72.4: that the re-check of all links has finished on the server, and that the search for better versions then replaces the
  103 files with another song and the 76 short ones. It runs only when no missing download waits.
- 2.71.2: 26 albums of 30 December were checked file by file (421 songs): folders, numbers and lengths were right.
  Of three, older files carried another cover, and hybrid albums had labels of the donor album. Both are repaired
  by the library retag, which opens every file once because the stored stamps are of the old form.
- 2.68.0: 534 editions that MusicBrainz moved to another album move at the refresh of their artist.
- 2.70.0: the dialog to connect a service was tested with a stubbed TIDAL login, not with real logins.
- 2.71.0: the first curation of an artist asks Deezer for the quality of every matched album (2-8 seconds
  on a copy for Bastille, Bakermat, Waylon Jennings and Frank Sinatra). Waiting Deezer downloads follow
  their new plan after that curation.
- Whether a YouTube Music login copied from Firefox lasts. One copied from Chrome ended after two hours.

## Live library round
Order: refresh, curate, remove unmonitored and stray files, empty and refill the queue, rename,
convert the remaining ALAC to FLAC, write tags, lyrics, artwork cache. Refresh and downloads are running.
The curation of all 610 artists is done (31 December, 07:59). Filling the queue afterwards
(`POST /api/v1/queue/tasks/process-monitored`) started it once more as command 62563, because lost sources had marked all plans
as outdated: the fault that 2.72.4 repairs. It goes on after a restart and fills the queue at its end.
Before 12 January: compare the recycle bin with the library and restore what no service offers any more.
Afterwards: start the stopped server apps, turn the periodic Plex scan on, compare Plex and Jellyfin.

## Open
- Imports are the slowest step of a download (1-8 minutes per album, two at a time). Measured on 2.67.0 for
  8 albums: 5 minutes identity, volume and tags, 3 placing the files, 2 checking them. Storing one song reads
  76 blocks of the database, half of them to keep the indexes of `TrackFiles` up to date. All those indexes are
  used or serve a foreign key, except `idx_provider_items_isrc`, which was not checked further.
- Lookups by MBID where our integer id is known: see `docs/TASKS.md`.
