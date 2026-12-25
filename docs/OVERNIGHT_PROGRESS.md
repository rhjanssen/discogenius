# Overnight progress (2.36.0 to 2.46.1)

Work of 24 and 25 December 2026 on Robert's machine. Earlier lists are in the git history of this file.

| Unit | PR |
|---|---|
| Two concerts, a take, a remix and mono are recordings of their own; a remaster counts once | #405 |
| Slow queries start at the artist or album they are about | #406 |
| Of two masters of the same quality, the one that is less flattened | #407 |
| Popularity from ListenBrainz; unmapped files fit a phone | #408 |
| Spotify and Amazon Music removed; how versions are chosen is written down | #409 |
| Playlists page: see, follow, complete, `.m3u8` for the media server | #410 |
| Downloads wait for a sign-in; removed files are kept 30 days; fresh releases start with known artists | #411 |
| Tags get all credits; choose the video codec; covers from small copies; 2.37.0 | #412 to #420 |
| One folder for stereo, Dolby Atmos and videos, or separate ones; switch later | #421 |
| The queue names the edition and its real source; refresh all artists means all | #422, #427 |
| `fanart.jpg` next to `folder.jpg` | #423 |
| YouTube Music: the whole list of albums of an artist | #424 |
| Three slow reads: finished commands, the import count, tests that measure time | #425, #426, #428 |
| A hole in an album is filled from an equal recording; "live" is read from track titles | #429, #430 |
| A failed album reports its real error | #432 |
| Mixes from your own library, artists you may like (2.39.0); refresh without waiting for TIDAL's search limit (2.39.1) | #433 to #445 |
| Followed playlists can download; the queue status has its own thread (2.40.0) | #446 to #448 |
| Nine indexes that repeated another one | #449 |
| Damaged files refused, Apple's ALAC repaired, unmapped files named by their title | #450 |
| Discover and Playlists on one page, two lists from ListenBrainz, playing any song | #451, #452 |
| TIDAL and Apple Music are asked by barcode before a search by title | #453 |
| Downloads and conversions wait when the disk is nearly full; one refused track no longer fails an album (2.42.0) | #455 to #458 |
| A refresh writes only what changed; an artist with thousands of albums in seconds (2.42.1) | #459, #462, #464 |
| A new user sees what needs doing; one scan finds existing music; recognition by sound asks once | #460, #461, #463 |
| 4,600 lines that nothing used are gone | #466 |
| A plan survives a service that reports the same album again (2.42.2) | #467 |
| Pages that asked the same thing twenty times; the queue shows the quality of the download itself (2.43) | #469, #470 |
| One popularity for tracks; the seek bar has the shape of the song (2.44.0) | #471, #472 |
| Albums by another artist no longer stand in for the real one (2.45.0) | #473, #474 |
| YouTube Music takes songs instead of the sound of videos; Deezer barcodes are kept (2.45.1) | #475 |
| Missing albums in the order people listen to them; a remix single is not the song (2.45.2) | #476, #477 |
| Curation counts songs instead of releases; files follow it (2.46.0, 2.46.1) | #478, #479 |
| Turning on videos looks up only the videos; a compilation counts for the artist's own songs only (2.46.2 to 2.46.4) | #481, #482, #483 |
| A full-screen player, colours chosen per cover, pages that spare a slow server (2.47.0) | #484 |
| Background tasks can be paused; file passes stop between files (2.48.0) | #485 |

## Findings

- **Downloads, for real.** On an empty installation with the `edge` image, each of TIDAL, Deezer, Apple Music and
  YouTube Music delivered one track and one two-track single, 30 to 151 seconds from request to library. The check
  script had a hole: its short release was one that no service offers whole, so all four runs took Apple Music and
  passed. It now fails when another service delivers. With all services signed in, quality goes before the order of
  services: TIDAL has the test single in 24-bit/96 kHz and wins over Deezer, also when Deezer is first.
- **Playlists.** In Robert's accounts 384 of 940 listed tracks are unknown to the library, nearly all by artists he does not
  follow. His YouTube Music and Deezer accounts hold no playlists with tracks, so those two are tested with
  recorded answers only.
- **ListenBrainz** allows one call per second and gives no listen counts for new releases.
- **Equal recordings.** MusicBrainz holds some performances twice. Letting the download plan use the other one filled
  2,190 tracks in 664 albums of a copied library. Curation must not count them: in a first version it did, and chose
  550 to 770 more editions, many of them half-filled compilations.
- **Audio recordings carry `artist_mbid` only.** `Recordings.artist_metadata_id` is filled for videos and empty for
  audio. A fixture that fills it proves nothing; the first version of the change above passed its test and did nothing
  on real data.
- **Build the image on Windows** only with LF in the Python files, or Deezer downloads fail with "ENOENT".
- **Broken files.** None of the reference apps plays a download to see whether it is whole: Lidarr logs a file it
  cannot read and leaves it for a manual import, Sonarr compares the running time, Picard shows an error. We decode
  every track once (0.14 s). About 1,450 copies gave no false alarm; 1 of 102 files on the live server was bad.
- **ALAC without end markers.** Apple serves some packets without the marker that ends them. ffmpeg drops such a
  packet and reports success, so Plex and Jellyfin have a short dropout and a conversion to FLAC would lose it.
  `alacfix` restores the marker; it was in the image already, switched off for downloads and never used elsewhere.
- **Barcodes.** TIDAL answers 20 and Apple Music 25 barcodes in one question and did not refuse once, against about
  two title searches a minute at TIDAL. Of 400 followed albums without a TIDAL match 50 were found, at Apple Music 25
  of 80. One barcode with a wrong check digit makes TIDAL refuse all 20.
- **ListenBrainz** answers some questions only with a token (the top songs of an artist). Not used; their artist radio
  is open and fits better.
- **MusicBrainz links to services are not always right.** For Santana it links to the solo page of Carlos Santana.
- **Music by somebody else.** Albums matched by title and length alone: 8,260 matches were covers, or other orchestras and
  soloists. An album now has to share a credited artist, its barcode, or the lengths of its tracks.
- **Fewest releases is not fewest songs.** The set cover chose a box of a hundred songs for two that were missing. Counting the songs
  took 100 artists from 46,701 to 42,196 tracks. A third of the rest is one song that MusicBrainz lists again for each compilation.
- **A clean-up must use the rule of the choice.** Twice now curation left an edition while the clean-up saw its files as other music.
- **The server.** Lidarr read every file of the same library day and night; with it and 14 other apps stopped a disk answers in 32 ms, was 174.
- **What the curation leaves.** On a copy with all 610 artists 22,039 editions are chosen, and 617 of them (2.8%) hold no recording that
  no other chosen edition has: mostly a studio album that is in a box as well.
