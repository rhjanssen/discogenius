# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [2.74.6] - 2027-01-01

### Fixed

- A cover or lyrics that an album without music left behind also goes when nobody follows the artist. "Remove stray files" did that for
  files it did not know, and curation for followed artists only.
- "Remove stray files" leaves music alone that cannot be imported, such as WavPack, DSD and AVI files. It saw them as strays.
- Some FLAC files never got their tags: when the new tags were one to three bytes shorter than the space for them, writing failed.
- Choosing the albums of an artist failed every time when the main edition of a shared album went and another artist still had
  an edition of it. That edition now becomes the main one.

## [2.74.5] - 2026-12-31

### Fixed

- The address of Plex or Jellyfin also works without `http://` in front.
- The last part of a library scan, which looks for files that Discogenius does not know, reads half as much from the database
  and lists the albums of an artist together. On a hard disk with 215,000 files it took about five hours.

## [2.74.4] - 2026-12-31

### Fixed

- The totals of the library are counted less often when counting is slow. With the library open on a slow disk, a count of
  half a minute or longer started again every five minutes.
- The log says which animated album cover or NFO file could not be saved, and why.
- An import that hangs is stopped on its own and tried again. It used to restart every running download as well. An import
  whose worker dies is also tried again instead of being marked as failed.
- Opus and Ogg files, such as downloads from YouTube Music, keep complete tags beside a large cover. Some could not be read
  back or tagged again, and the pages of others were numbered wrongly, which strict players report as a gap in the sound.
- Switching off one edition of an album says how many files that removed, as it already did for a whole album.

## [2.74.3] - 2026-12-31

### Fixed

- The download queue and Wanted open faster on a hard disk. A waiting album no longer keeps a copy of its whole track list in
  the queue: with 7,000 waiting albums that was 84 MB, which every page of the queue read along. The tracks come from the
  download plan when the album starts, as before. Albums that already wait keep their old copy until they leave the queue.
- Pages of the queue, Wanted, albums, songs and artists look up their details six at a time instead of three.
- Looking for the last list of stray files no longer stops the whole app for a few seconds.

## [2.74.2] - 2026-12-31

### Fixed

- Rescanning the library and "Apply metadata settings" check files on a hard disk about six times faster: they list the
  folders of an artist first, a few at a time, instead of asking for every file on its own.

## [2.74.1] - 2026-12-31

### Fixed

- "Apply metadata settings" no longer reads the whole list of files while it holds the database. On a large library on a
  hard disk that stopped every download, import and refresh for more than two minutes.
- "Apply metadata settings" goes on after a restart instead of failing, and "Retag library" and "Rename library" no longer
  fail after five restarts.
- Lyrics and ReplayGain for the whole library no longer wait until every FLAC is recompressed, which can take weeks. The
  conversion makes way for them and then goes on where it was.
- While downloads are imported, a pass over the whole library (FLAC, lyrics, ReplayGain) no longer keeps one of the three
  task workers busy with waiting.
- Imports are a lot faster on a hard disk. Two imports and all downloads shared one thread, so each slow read of the
  database stopped all of them. Each import now has a thread of its own, and tasks no longer keep a worker free for them.
- "Apply metadata settings" and a rescan find the albums and folders of an artist in an index. That took up to 48 seconds
  for an artist with many files.
- Importing a song waits once less for the hard disk, and no longer starts a separate program for every folder.

## [2.74.0] - 2026-12-31

### Added
- **Settings for tags and names can be applied to the music you already have.** Metadata has "Retag library" and Media
  management has "Rename library". Both work artist by artist beside your downloads and go on after a restart. The other
  settings already work through the whole library when you save them, and now say so.
- Artists can be sorted by size on disk. The library shows under each artist how many albums you keep and the value you sort
  by: listeners, size, last scan or date added. The list of artists has a column for the size.
- Unmonitoring an album tells how many files went, and how many days the recycle bin keeps them. Unmonitoring an artist
  tells that the albums and files you have stay.

### Changed
- Covers in the library are smaller: eight in a row on a Full HD screen instead of six.
- Audio and video quality are chosen the same way, from low to maximum, and each choice is explained. The texts about album
  artists, codecs, unmonitoring and newly found artists are clearer.
- Longer tags are written into FLAC and MP3 files in one go. On a hard disk an import of an album spent minutes on it.
- Applying metadata settings and the daily folder scan run beside downloads and imports. They used to wait until everything
  else was quiet and held up all other tasks meanwhile.

### Removed
- "Clean up" for the artwork cache and the preview step of the library-wide rename and retag. The first was needed once, for
  covers of early versions.

### Fixed
- A file that had to move to the edition you follow, but did not get there because the app stopped, was taken back to its old
  edition by the next scan. The move is finished now.
- When Plex or Jellyfin did not answer in time, a new album stayed unknown there until its next full scan. Discogenius tells it
  again ten minutes later.

## [2.73.0] - 2026-12-31

### Added
- **A followed playlist can bring the albums its tracks are on.** That is the step between only the tracks and everything
  by their artists. The artists stay unmonitored, an album you removed stays away, and the single of a song brings the
  studio album that it came on later. Following a playlist now asks right away what to download.
- The lists Discogenius makes itself, such as Discover weekly, can download too. A song of an artist you do not have is
  first searched for at your streaming services.
- An album on an artist page and in the library shows how many of its songs you have, also when it is not monitored. Until
  now you could not see on which album the songs of a playlist had landed.

### Changed
- Downloads are limited per streaming service and no longer in total as well, so a slow service never holds up another.
  `DISCOGENIUS_MAX_CONCURRENT_DOWNLOADS` no longer does anything.
- The large player uses the whole window on a desktop. The cover and its controls stand in the middle of the left half, the
  waveform is as wide as the cover, and the queue has the right half.

### Fixed
- An artist you add after having looked at it earlier could stay without albums. The clean-up of unused data had removed
  them, and the app did not ask for them again because the artist itself had not changed.

## [2.72.6] - 2026-12-31

### Fixed
- When two followed editions of one album share a source, a download for the second one was stored on the first. The
  second stayed missing and was downloaded again, or the import refused it because the first had a better copy.
- An edition of extended remixes was followed although the service only has the short ones. A song that is much shorter or
  longer than asked now counts as the recording whose length it has, when it is matched to that one too.
- A download whose import failed lost its album name in the history and showed the error text twice.

## [2.72.5] - 2026-12-31

### Changed
- Album editions that do not fit beside each other go into a menu instead of behind a scrollbar.

### Fixed
- An extra edition was followed for a song the library already had when MusicBrainz calls it "extended" or "edit" on one
  release and not on the other. With the same recording code and the same length it is one song.
- Apple Music was reported as gone, and came back seconds later, when the app itself was waiting for a slow disk at the
  moment it checked the connection.
- The log blamed another task for the database being busy when the app's own thread was the one that was slow.

## [2.72.4] - 2026-12-31

### Changed
- A release with the same barcode as the edition is matched by length when the service leaves "(extended version)",
  "(live)" or "(demo)" out of its titles or lists the songs in another order. On one in seven releases of a large library
  that adds 319 songs.

### Fixed
- One song that a service no longer had made the next search for missing music curate every artist again: hours on a large
  library, and because downloads went on meanwhile, it never ended. Only the artists whose albums took that song or album
  from that service are curated now.
- Some songs were linked to the song next to them: "Watch Her Ride" on Crown of Creation, all bonus tracks of Big Music
  one place off. MusicBrainz has recording codes (ISRC) under the wrong song, and a code always won. It no longer does when
  the title and the length say otherwise, or when the album has a track with exactly that title. Links are checked again
  once in the background after the update, and files with another song are replaced.
- When links to a service were checked again, the download plan of an album that takes songs from another album's source
  stayed outdated until its artist was curated: about 1,000 of 23,851 plans of a large library. It is renewed right away.

## [2.72.3] - 2026-12-31

### Fixed
- The message after a partly imported album called every other song "still wanted", also one that the library already had
  in a better copy.

### Changed
- Choosing the next download read up to two hundred waiting downloads with everything they carry, 7 to 9 seconds on a
  busy disk. It reads their order from an index and then only the one that is next.
- A page far down the download queue took 15 seconds on a busy disk, to count how many downloads go before it.
- Curating an artist read the plans of the whole library to see which songs other artists already bring in, 60%
  of all reads for that step. The check for better versions did the same for every track. SQLite now knows how
  many plans a library has, and starts from the songs.

## [2.72.2] - 2026-12-31

### Fixed
- A curation of the whole library stopped for good at the third restart of the app, also when it was getting on well.
  Only restarts without any finished artists count now.
- Deleting files from a page, or no longer monitoring an album, stopped every other page while a busy disk was read:
  up to 13 seconds on a large library. It runs on a thread of its own now.
- After a scan, putting files back on the edition of their folder kept every other write waiting: 19 seconds for 44 files
  on a busy disk. It makes room after every tenth of a second now.
- Curating an artist looked up the sources of every chosen album while no download or import could write. For an artist
  with hundreds of albums that held up the rest of the app for minutes. It looks them up first and only then writes.

### Changed
- The totals of an artist, counted after every import, scan, curation and deletion, read six to eight times fewer places
  on the disk.

## [2.72.1] - 2026-12-31

### Fixed
- A FLAC file that stops halfway was imported as if it were whole. The import plays every file to the end, but the
  decoder reports no error when a file ends between two pieces. It now also compares the length with what the file says.
- Adding lyrics and extras after an import failed for the whole batch when one of its files had already made way for a
  better copy, and Activity then said that the album was not available on the service.

## [2.72.0] - 2026-12-31

### Added
- An empty library shows what is worth checking first: the music folder, the streaming service, the quality and the releases to keep.

### Fixed
- The texts about scanning said that tags are not changed. New albums that a scan recognises do get your folder names and tags.
- On a busy hard disk, opening an album, an artist, a song or a video could make the whole app wait for seconds.
  Those reads no longer hold up other pages, downloads and tasks.
- Curation kept some albums only for a song of another artist that your library already had: a Jackson 5 collection for
  one solo song of Michael Jackson, with fourteen songs you had twice. Such an album now goes.
- The file history left out the files you delete yourself.

## [2.71.2] - 2026-12-30

### Fixed

- When MusicBrainz moved a song of an album in your library to another recording, or added a song, the update
  of that edition failed and it kept its old data. The next refresh of the artist now updates it.
- A song that lasts 5 to 10 seconds longer or shorter than MusicBrainz lists was downloaded again and again, and
  sometimes a lossless file made way for a compressed one. The check before a download now follows the import,
  and an import never replaces a good file by one that sounds worse.
- When a renumbered album made songs change places, "Rename files" deleted them and downloaded them again. The songs
  now move to their new names. Of two files of the same song it keeps the better one instead of deleting both.
- An album put together from several releases kept labels of those other releases in its files: a year, a
  disc name, a review or a sort name of another album. Downloads now drop what the catalogue does not fill.
- When an album got another cover, files that were already in the library kept the old one, also after
  "Retag library". A retag now sees that the cover changed. The first retag opens every file once.
- Curating the whole library started again with the first artist after a restart of the app. It now goes on where it was.

## [2.71.1] - 2026-12-30

### Fixed

- With equal quality the app chose the service of which it had stored more details, instead of the
  one that you rank higher. This grew with 2.71.0, which made albums move from TIDAL to Deezer.
- An MP3 of 128 kbps at Deezer counted as one of 320 kbps, so it went before better compressed audio elsewhere.

## [2.71.0] - 2026-12-30

### Changed

- Deezer lists every song as FLAC, also the older ones that it only has as MP3. The app now asks
  Deezer what it really has of each matched album before it plans a download. An album that is
  compressed there comes from a service that has it lossless, also when Deezer ranks higher.
- Refreshing an artist no longer looks up thousands of merged MusicBrainz numbers that nothing
  in the library uses.

### Fixed

- A plan of mostly MP3 songs with one hi-res song went before a wholly lossless album.
- After signing in to Apple Music the settings page showed the login only when the dialog was closed.

## [2.70.0] - 2026-12-30

### Changed

- Connecting a streaming service happens in a dialog on the settings page. The separate page for
  it is gone. A connected service has a button to renew its login.
- When no song of an album can be imported, the message says why. A disk that is too slow is no
  longer reported as a problem with the network.
- The list of available playlists needs fewer reads from the disk.
- When a service needs a new sign-in, the app no longer writes that on every waiting download, and
  removes it from all of them afterwards. With thousands of albums waiting that kept other work back.
- In the dark theme menus and pop-ups let far less of the page through, close to what Windows does.

### Fixed

- The app bar and the navigation left the screen when a dialog opened on a page that was scrolled down.
- A cover that still had to be written is no longer forgotten when the library is offline for a moment.

## [2.69.0] - 2026-12-30

### Changed

- Importing an album does less work. The full cover is fetched once instead of twice, and the
  picture and background of the artist are only fetched when they are missing.

### Fixed

- The active search box has its coloured line back: the four colours of the logo, or those of
  the cover on the pages that show one.
- At the end of an import the app looked for old warnings about the album while everything else
  waited. That could take 30 seconds. It now looks first and only waits to remove them.

## [2.68.1] - 2026-12-30

### Fixed

- Deezer has part of the older music as MP3 only, but still showed it as FLAC for albums that
  were stored before 2.65.0. Every download of it failed and the song stayed missing. After
  such a refusal the app now reads which quality Deezer has, so that the next search picks
  another service or the MP3.
- Songs that Deezer does not play in your country are now known as such when the album is read.
  The app only found out by a failed download.
- One song that failed after part of it was saved no longer makes the import of the whole album fail.
- A song that Deezer delivered was thrown away and fetched three times when Deezer no longer
  knew the album around it.
- A YouTube Music login that Chrome ties to your computer stops working within hours when it is
  copied. The app now refuses such a login right away and explains how to do it with Firefox.
  It also no longer tries again with a session that YouTube ended.
- An album whose original cover is larger than 32 MB got no cover. It now gets the 1200 pixel
  copy.
- The warning about songs that play as a preview but do not download names the songs.

## [2.68.0] - 2026-12-30

### Changed

- Settings are one page on a wide window. The list of categories follows along while you scroll
  and goes to a category when you choose it. Two columns where there is room. A phone still
  shows the list first and one category at a time.
- Plex and Jellyfin have their logo in the settings.
- A refresh of an artist is much faster when little changed. A new rating or web link no
  longer leads to a comparison of every song, and the credits of the songs are asked for per
  32 albums instead of per album. On a test copy, 1,181 albums of U2 without changes went from
  33 to 8 seconds.
- With the public metadata server, an album that is out for longer than a month is asked for
  once in 60 days, as in Lidarr, instead of at every refresh of its artist. Refreshing an
  artist by hand still asks for everything.

### Fixed

- An edition that MusicBrainz moved to another album stayed under the old one for good. It now
  moves too, with its files, your choice for it and a waiting download.
- Every start of a download first looked up all other sources of the album, which stopped the
  progress of the other downloads, for 27 seconds on a busy disk. They are now looked up only
  after a source failed.

## [2.67.0] - 2026-12-30

### Changed

- A song list has one quality column: the quality of your file, or what the service offers
  while there is no file. The info button of a song shows both.
- The review of an album and the biography of an artist moved from the header to an About
  section at the bottom of the page, in two columns on a wide window. The title now lines up
  with the top of the artwork and the buttons with its bottom.
- The full player is calmer: no 10 and 30 second buttons and no second volume slider, a
  smaller cover, and the quality on a line of its own. Its background has the same colours as
  the pages.
- The background made from artwork is livelier. The largest colour of a cover fills more than
  one corner, and the layer over it no longer greys the colours.
- An album in the queue is one row with its total progress. A button shows its tracks.
- A song list on an artist or album page shows the names of the artists without a picture. The
  popular songs of an artist have an artist column only when somebody else is credited, such
  as The Police with Sting.
- The placeholders of a cover grid fill the window and line up with the covers that follow.
- The readme is shorter and plainer, with a new recording of the interface.

### Fixed

- The Tracks and Albums lists open about three times faster on a hard disk. The details of a
  page are read in three parts at once, and offers are left out for songs that have a file.
- Opening Settings > Filters stopped the whole app while it counted the albums by other
  artists, for over a minute with a large library on a hard disk. It now counts only when you
  choose to keep fewer of them, and beside the app.
- The sections of an artist page appear from top to bottom. The videos could come first and
  then jump down.
- A page waits 45 seconds for a slow disk before it says that it failed. Some gave up after 10
  or 15 while the server was still reading.
- Refreshing an artist reads far less from the disk: the check whether an album is still
  complete reads about a tenth of what it did.
- An album leaves the queue when every track that the service offers is imported. It stayed there
  for good with "Offer needs refreshed track information" when the service lacked a track.
- YouTube Music keeps the cookies that YouTube renews during a download, as a browser does.
  Every request used the ones of the moment you connected.
- The player, the player bar and Up next name every credited artist, not only the first.
- The queue page asks the server for its list once per change instead of several times a second.
- The info window of a song no longer redraws without end while it is open.
- After an update Apple Music no longer asks for attention while its decryption container is
  still starting. It gets a minute and a half; on a busy hard disk 20 seconds was too short.
- "Reconnected" shows as a plain message instead of a success.

## [2.66.0] - 2026-12-30

### Added

- Connecting YouTube Music takes one paste: a copied request, a cookies.txt export or a Cookie
  header. Discogenius asks YouTube whether it accepts the login, and saves it only then.

### Changed

- Pages, lists and tables show a spinner that says what they wait for, in place of drawn
  placeholders that did not look like the page. Cover grids keep their placeholders.
- On the connect page the panel scrolls by itself and the logo stays in view. An error shows
  once, next to the field.
- The navigation pane has the standard Fluent width.

### Fixed

- The accent colour follows the song that plays, as the background already did. It stayed on
  the default colour on every page without artwork of its own.

## [2.65.2] - 2026-12-30

The changes of 2.65.1, for which no Docker image was published: a test of the release
build failed on its own timing.

## [2.65.1] - 2026-12-30

### Fixed

- After the weekly database compaction, imports go on at once. The app folded gigabytes
  of changes into the database while nothing else could write, which took over ten
  minutes on a hard disk.
- Matching a music video with its song reads far less for songs that are on hundreds of
  releases. It took up to a minute each on a busy hard disk.
- System status names a YouTube bot check in one plain sentence, and no longer says that
  a part of YouTube Music is missing when the server is only slow.
- An album is checked, converted and tagged with up to four files at a time before it goes
  into the library, instead of one by one. On hard disks that takes about a third of the time.
  The setting for file workers can lower it.
- Removing the lesser copies that a new album replaces is now part of "Enrich imported
  files". It ran inside the import, where it stopped all downloads for half a minute.
- The activity history keeps the name of an imported album. It said "ImportDownload:
  completed" for part of them.
- When the saved YouTube cookies have expired, the app says so and tells how to export
  new ones. It only mentioned the bot check that follows from it.

## [2.65.0] - 2026-12-30

### Fixed

- After an import, the check for files that are already there and the clean-up of
  unmonitored files read one album or artist. They read the whole library before,
  which took over a minute each on a busy hard disk.
- A signed-in Deezer now says per track in which quality it has the music. Every
  track counted as FLAC before, while part of the older catalogue exists as 128 kbps
  MP3 only. Such albums were chosen for Deezer and then arrived half empty. Stored
  albums follow with their next track list refresh. Where 128 kbps is the only
  source and the quality profile allows it, it is downloaded instead of refused.
- Curating an artist read every monitored album to find the ones you chose yourself,
  and queueing an album went through the whole download queue. Both now go straight
  to the rows they need. So does removing the covers of a deleted album.
- An import and an artist refresh hold up other changes for less long. The app kept
  six indexes up to date that nothing reads; the database maintenance removes them.
  The popularity and video updates now let other changes in between.
- The first start of a new version no longer sets the owner of every music file again.
  With the library folders mounted one by one that happened at each update, and took
  minutes to hours on a hard disk.
- Searches and track lists of Apple Music failed with "fetch failed" while the app was
  busy, and those albums were skipped until the next refresh. A connection now gets
  5 seconds instead of a quarter of a second.
- YouTube downloads pause between tracks, with yt-dlp's own preset against rate
  limits. Without a pause YouTube sooner asks for a bot check, and that stops all
  its downloads for hours.

## [2.64.0] - 2026-12-30

### Changed

- **A followed playlist can download all of its own tracks, and nothing else.** Auto-download skipped the artists you do not have, unless you let it monitor them, which brought everything they made. It now looks up the album of each such track and downloads only the track. "Also monitor artists you do not have" is still there as a choice.

### Fixed

- Renaming moves an album's own `album.nfo` along with its tracks. It stayed behind and was copied instead, so every renamed album left a folder holding only that file. A rename also clears the ones that are already there. The step that made those copies, and looked up every track for it, is gone; the daily folder scan already writes the files each folder should have.
- A rename removes the old folder as soon as its last file has moved, not after the whole artist, so an interrupted rename no longer leaves empty folders. With **Remove stray files** on, the daily folder scan also removes folders that have been empty for a day.
- Hidden working copies (`.discogenius-tags-…`, `.discogenius-rewrite-…`) that a kill or power cut left in an album folder are removed by the daily folder scan. They stayed there for good, each as large as the track.
- An import that was cut off after its files were in place, for one by an update or a stop, is finished at the next start. It was reported as failed with "0 exact offer contexts", and the album was downloaded again.
- A playlist asks again the next day for a track whose download failed, from another source when the first one turned out bad. It asked once and never again. A track you deleted yourself stays away.
- Tracks on a playlist are recognised when MusicBrainz writes the artist's name in another way, such as a‐ha.
- A single track you download of an artist you do not follow keeps its album in the catalogue until the file is imported. Housekeeping could remove it while the download was still waiting.
- An artist of a streaming service is no longer taken for a namesake because that one has more albums, or because the name begins the same. When the name leaves doubt, the two must have an album in common. Following a playlist with new artists could bring the wrong discography in.
- The artist column of a playlist is readable on a screen of 1024 pixels: the album column shows from 1280.
- Importing a single track that was never matched with MusicBrainz no longer ends in "Cannot read properties of undefined" in the log; its status is stored.
- "Clean library", "Compact database", "Move artist" and a full rescan get their turn after ten minutes. They could wait for ever while there was always another import; long tasks now stop at a safe point for them and go on afterwards.
- Work on files goes side by side on fast storage. The app always fell back to one file at a time, also on an SSD.
- Deleting several unmapped files checks each one again right before it goes, in case an import has just linked it.
- The daily housekeeping no longer goes through every album of every service to find karaoke and cover releases, which took over half an hour on a hard disk. An artist refresh does it for that artist's albums.
- Lists: the picture in the first column no longer touches the name on a phone, and the eye and the lock in a row show the current state, like on the cards. Albums and videos without a picture show an icon in lists, not a broken image.

## [2.63.0] - 2026-12-30

### Added

- An artist now has clear states, as in Lidarr and Sonarr: active or ended, complete or incomplete, and what the app does for them: all releases, only new releases, or nothing.
- "Remove from library" on the artist page takes an artist out, with every album and video that is only there because of them, and with their files only when you ask for it.
- An album that is not monitored because its songs are on other albums is marked Redundant on the artist page, with the name of the album they are on. This also goes for singles that were never monitored.

### Changed

- Calmer status colours everywhere: coral, amber and green of the same strength, as in Sonarr's redesign, that no longer clash with the orange of the logo.
- Unmonitoring an artist leaves every album and file as it is, also with "Remove unmonitored files" on. Nothing is added, searched, upgraded or cleaned up for them any more; an album you choose yourself is still fetched.
- "Only new releases" means what came out since you added the artist.
- The artists page shows everyone in the library, also those you no longer monitor.
- Following a playlist answers at once; its music is looked up in the background.
- `GET /health` tells only the name and status of each service, no account details.
- Without Docker, the app listens on `127.0.0.1` unless `DISCOGENIUS_BIND_IP` says otherwise, as `.env.example` always said. The Docker image sets it to `0.0.0.0`, so nothing changes there.

### Fixed

- Audio that is not the song (another recording, a preview of 15 seconds, the sound of a music video) is refused at import, and another source is tried. Files like that in the library are replaced when a right source is found.
- One interrupted file change no longer holds up every download.
- The clean-up only removes files it knows, and leaves music it does not recognise.
- One broken Apple Music track no longer pauses every Apple Music download.

### Removed

- One-time repair code that ran at every start.

## [2.62.0] - 2026-12-29

### Added

- Added reusable pure Fluent UI v9 `VolumeControl` (`SpeakerMute`/`Speaker1`/`Speaker2` toggle button with WAI-ARIA `aria-label="Mute"` + `aria-pressed` + dynamic tooltip and `<Slider>`, hidden on `@media (hover: none)`), shared between `FullPlayer.tsx` and desktop `PlayerBar.tsx`, plus mount-scoped playback keyboard shortcuts (`Space`, `M`, `ArrowLeft`/`ArrowRight`, `Shift+N`, `Shift+P`) ignoring editable/interactive targets.
- Added 1-click **"Clear filters"** (`MenuDivider` + `MenuItem`) in `FilterMenu.tsx` (across all 5 consumer pages, with `flushSync` for shared-state callers), a `FilterMenu` library-status filter and `ConfirmDialog` on `Unfollow` in `PlaylistPage.tsx`, a `ConfirmDialog` on `"Download all"` in `MissingPage.tsx`, and `SettingsLabelWithHelp` on `PlaylistSyncField` in `MediaServersSettingsSection.tsx`.

### Changed

- Eliminated full scans and N+1 SQL queries across hot paths: scoped `ArtistStatisticsService` `library_state` (removing `LibraryAlbums` from `KNOWN_FULL_SCANS`), upgraded `TrackQueryService`, `VideoQueryService`, and `queryMonitoredVideoDownloadStats` to covering partial indexes (`idx_track_files_audio_completion`, `idx_track_files_video_completion`, `idx_track_files_videos`), batched `listMissingEditions` `commands` error lookups (`<= 1` query per page via `idx_commands_name_status_ref_id`) and collapsed its 3 correlated `TrackLibraryIndex` subqueries into 1 grouped pass, replaced `AlbumPage` `attachCanonicalFilesToTracks` `OR`-scan with an indexed `UNION`, batched `playlist-service.ts` per-artist `findRecordings` lookups via `idx_artist_metadata_name`, and enforced `Libraries.enabled = 1` across playlist and `ArtistPage` top-track probes.
- Migrated `routes/system-status.ts` `router.param("backup")` to async `backupFileAsync()` (`fsp.stat`), eliminating synchronous `fs.existsSync` from the Express request handler.

### Removed

- Subtracted dead no-op cache invalidation, worker IPC, zero-caller exports, and sync/legacy wrappers: deleted all 5 `invalidate*DownloadStatus`/`invalidate*DownloadState` functions, `CacheInvalidateTarget`/`forwardCacheInvalidate`/`cacheInvalidate` IPC, `getReleaseGroupDownloadStatsWithArtistAudioSummary`, `ARTIST_WANTED_RELEASE_GROUPS_SQL`, `mergeExtraDeletionResults`, `mediaCoverFileSha256Async`, `hasSpatialAudioQuality`, `listBackups()`, `resolveWaitingAcquisitionPlan()`, `curateArtistVideos()`, and `releaseExtrasOfReplacedTrackFiles()`.

## [2.61.0] - 2026-12-29

### Added

- Added structured Plex/Jellyfin `comparisonReport` persistence (capped at 200 entries per bucket with exact totals) on `ReconcileMediaServers` and a collapsible pure Fluent UI v9 `Accordion` (`ComparisonDetailsAccordion`) in `MediaServersSettingsSection.tsx` grouping `split`, `misidentified`, `mixed` (with manual-split callout), and `errors`.
- Added global `/` (unmodified, outside editable inputs) and `Ctrl+K`/`Cmd+K` keyboard shortcuts, `Escape` dialog dismissal, and `aria-keyshortcuts="/ Control+k"` on `GlobalSearch`.
- Added `{ kind: "mediaServerChange" }` IPC bridge from command worker threads to the main thread (`command-worker-protocol.ts` + `command-worker-pool.ts`), ancestor-folder collapsing, serialized non-overlapping `tellMediaServers()` flushes with mid-flush follow-up rescheduling, and `flushMediaServerNotifications()` on graceful shutdown in `server.ts`.

### Changed

- Eliminated the remaining multi-second SQLite write-lock holds across curation, import commit, and unmonitored-file settlement: split `curateArtistVideos` into read-only `planArtistVideoCuration` + diff-only `applyArtistVideoCuration` (0 write-gate grants on no-op), removed the `decide()` fallback inside `"curation:audio-library"`, upgraded `LibraryFilesService.prepareLibraryFileUpsertAsync()` and `OrganizerService.releaseReplacedTrackExtrasAsync()` so `"import:media-commit"` and `"import:replaced-track-extras"` execute zero `fs.*Sync` inside `sqliteWriteGate`, and preloaded destination/sidecar state outside `"unmonitored-files:move"` with single `UPDATE TrackFiles` and chunk size `10`.
- Upgraded `buildTrackFileCompletionExistsPredicate()` (`track-file-completion.ts`) to covering partial index `idx_track_files_audio_completion` (zero `TrackFiles` heap reads) and upgraded `getAlbumLocalQualitiesMap()` to query by integer `tf.release_group_id` (`idx_track_files_release_group_id`) + `tf.file_class = 'audio'`.

### Removed

- Deleted dead `updateAlbumDownloadStatus`, `updateArtistDownloadStatus`, `updateArtistDownloadStatusFromAlbum`, and `updateArtistDownloadStatusFromMedia` (4-way `UNION`) and all call sites including wasted `download:album-status` and `manual-import:status` write-gate locks.

## [2.60.0] - 2026-12-29

### Added

- Added `relinkUnresolvedPlaylistTracks()` to relink followed playlist tracks whose `recording_id` became resolvable via provider matches or catalog updates (skipping the write gate when 0 matches exist) and extracted shared `resolveBestAudioFilesByRecording()` across `.m3u8` export and Plex/Jellyfin playlist sync.
- Added `ensureIndexDefinition()` on boot so upgraded covering index definitions (`idx_commands_album_outcome`, `idx_commands_failed`) are rebuilt cleanly in place without manual migrations.
- Added `albumVideoCovers[]` coalescing on `EnrichImportedFiles` for same-provider TIDAL/Apple Music imports (backwards-compatible with singular `albumVideoCover`) with per-cover error isolation.

### Changed

- Eliminated multi-second SQLite write-lock stalls during file deletion (`library-delete:folder` and `library-delete:statistics`): removed all `fs.*Sync` calls from inside `sqliteWriteGate`, enforced strict `albumFolderLock -> hddIoPermit -> sqliteWriteGate` ordering with crash-safe `FileMutationJournal` phases, switched folder-extra cleanup to indexed queries, and moved `ArtistStatisticsService` refreshes to `refreshAsync()` outside the write gate.
- Sped up live SQLite backups and health checks: opened backup source `{ readonly: true }`, ran off-thread `PRAGMA wal_checkpoint(PASSIVE)` after closing the source handle, tuned private `auditCopy` (`locking_mode = EXCLUSIVE`, `cache_size = -131072`, `temp_store = MEMORY`), added 4-phase progress + cancellation, recorded integrity under `"backup:record-integrity"`, made `idx_commands_album_outcome` and `idx_commands_failed` covering indexes, and reused the 7-day health pass for 24-hour counts.
- Added 404 fallback to stored `{ title, image }` when re-syncing rotated followed mixes, and updated `PlaylistPage.tsx` to always dispatch `dispatchActivityRefresh()` with a concise Fluent info toast.

### Removed

- Subtracted dead legacy API routes, history shims, and one-off pre-v2.50 repair helpers (`+1/-931` in routes/history and `+6/-448` in repairs): removed `/metadata/*`, legacy `/monitoring/{start,stop,download-missing,check-upgrades}`, `GET /v1/history/events`, `GET /api/retag/derivative-sources`, `activityEvents`, `getActivityEventsPage`, `repairTrackFileLibraryRootLabels`, `correctVideoQualitiesFromDimensions`, `drop-downconvert-setting.ts`, and retired `idx_track_files_root_labels`.

## [2.59.0] - 2026-12-29

### Added

- Added optional `albumVideoCovers?: boolean` capability on `ProviderCapabilities` (`tidal` and `apple-music`: `true`; `deezer`, `youtube-music`, and `soundcloud`: `false`) so non-supporting providers omit dummy `albumVideoCover` payloads, skip unnecessary `getAlbum()` calls, and coalesce cleanly in `EnrichImportedFiles`.
- Added discoverable native Fluent `Select` toggle, sticky `role="toolbar"` selection bar, and `Move to top` / `Remove selected` actions in `QueueList.tsx` (with balanced compact-mobile wrapping and `36px` touch targets).
- Added `clearOfferBugsForImportedMedia()` (called on import) and `pruneStaleOfferBugs()` (called during housekeeping) to clear resolved or unmonitored `download.offer_bug.*` warnings automatically.
- Added distinct `aria-label`s for Settings > Monitoring cleanup preview links, real `<Label htmlFor>` / `id` / `name` wiring across `GlobalSearch`, `SettingsToggle`, and `MonitoringSettingsSection`, and compact-mobile inset margins on `StrayFilesDialog`.

### Changed

- Split `scan:rebind-monitored-editions` into `scan:follow-recordings` + read-only collection outside `withSqliteWriteGate` + `<= 50`-row commit chunks; chunked `scan:prune-duplicates` (`<= 25` groups) and pre-statted/precomputed `expectedPaths` + warmed `caseSensitivityCache` outside the write gate so `metadata-backfill:file` and `scan:prune-duplicates` execute zero `fs.*Sync` inside SQLite write locks.
- Rewrote `getSidecarIdentity` (`OR` to covering-index `UNION`), `AudioTagService.getAffectedArtistIds` (`json_each` driving `TrackFiles` PK seeks), `buildScope(albumId)`, `readStoredConfig()` (`WHERE key >= 'settings.' AND key < 'settings/'` PK range seek replacing case-insensitive `LIKE 'settings.%'`), and `ArtistQueryService.getArtistPage` (`idx_metadata_files_artist` / `idx_extra_files_artist`, `idx_track_files_audio_completion`, removed dead `provider_albums` CTE and N+1 `Albums.images` lookups, 3-branch `wanted_groups` `UNION`, and `idx_track_files_videos`).
- Hardened Plex/Jellyfin reconciliation and playlist sync for 194k-track libraries: paginated `PlexClient.listByType()` and `JellyfinClient.listAlbums()` (`2000`/page), replaced per-album `isEditionOf` IPC loops with single-read `editionReleaseGroups`, threaded cancellation/progress/yielding, marked `ReconcileMediaServers` non-retry-safe in `isInfrastructureRetrySafe()`, matched `ref_id IN (?, 'all')` for `lastPlaylistSync`, gated `Repair in {name}` on `repairableCount`, and isolated per-folder `scanFolder()` errors.
- Switched `HistoryPage.tsx` `completedWithWarning` warning messages from error red to neutral secondary text (`tokens.colorNeutralForeground2`) and improved `ExpandableMetadataBlock` ellipsis truncation.

### Fixed

- Fixed `playlist-sync.ts` deleting existing managed Plex/Jellyfin playlists when `filePaths.length > 0` and 0 tracks were indexed on the media server yet; playlists are now deleted only when unfollowed or genuinely empty.
- Fixed `pruneOrphanDownloadFolders()` in `runtime-maintenance.ts` deleting parent directories that contained active `job_<id>` staging workspaces after 24h, wrapped `download:import-handoff` in an atomic transaction clearing `entry.downloadPath` immediately, and cleanly re-queued vanished pre-mutation staging imports via `MissingImportFilesError`.

## [2.58.0] - 2026-12-28

### Added

- Added `flushAlbum()` on `AudioTagService.createRetagSession()` so library-wide `RetagFiles` cleans up prepared-cover temp directories per completed album instead of holding them open across the entire run.
- Added `retireSupersededCleanupCandidates()` on full `RescanFolders` completion so resolved stray-file candidates are cleared automatically.
- Added a nested native Fluent UI v9 `ConfirmDialog` guarding permanent "Remove all stray files" actions in `StrayFilesDialog.tsx`.

### Changed

- Replaced `O(N^2)` scope-album scanning in `nextScopeAlbum()` with an `O(1)` `afterPath` / `ORDER BY ordinal DESC LIMIT 1` cursor, and replaced `O(N^2)` candidate selection in `rename-work.ts` with an `O(album)` in-memory `plannedSet`, `scanOffset`, and 64-id `json_each` cursor.
- Shared one lazy per-album `RetagSession` inside `ConvertLossless` (`convertAlbum`) so multi-track ALAC albums warm prepared covers and sync credits once per album instead of per track, while durably persisting `fileFacts`.

## [2.57.0] - 2026-12-28

### Added

- Added native Fluent subtle `Dismiss20` cancel buttons on `running` (guarded by `ConfirmDialog`) and `queued` (immediate) rows in `CommandList.tsx`, backed by `api.cancelCommand(id)` (`DELETE /api/v1/command/:id`).
- Added `GET/POST /api/v1/config/media-servers/:server/playlists-sync` (`lastPlaylistSync` + `queueMediaServerPlaylistSync`) and `PlaylistSyncField` (`Sync playlists` button with live status polling) in Settings > Media Servers.
- Added `CommandQueueManager.coalesceQueuedRetagFiles()` and `CommandQueueManager.coalesceQueuedEnrichImportedFiles()` (invoked once in `CommandExecutor.start()` under `commands:coalesce-retag` and `commands:coalesce-enrich`) plus `CommandQueueManager.enqueueOrCoalesceEnrichImportedFiles()` (`ENRICH_COALESCE_MAX_FILES = 250`, per-provider merging skipping `albumVideoCover`/`started`/malformed rows).
- Added `rebindFilesToMonitoredEditionsAsync()`, `restoreEditionLinkageFromPathAsync()`, and `pruneDuplicateTrackedAssetsAsync()` committing multi-file updates in single labeled transactions (`scan:rebind-monitored-editions`, `scan:prune-duplicates`).

### Changed

- Replaced `groupmod`/`usermod` in `docker/entrypoint.sh` with O(1) numeric-validated atomic `awk` (`mawk`-compatible) `/etc/passwd` + `/etc/group` rewrite, added `--no-log-init --no-create-home --home-dir /home/node` to `Dockerfile`, and fixed `normalize_tree` ordering so recursive `chown` runs only when the pre-`chown` owner differed and shallow `chown` succeeded.
- Guarded `Repair in Plex/Jellyfin` in Settings > Media Servers with `ConfirmDialog` before sending `fix: true`.
- Included `EnrichImportedFiles`, `ReconcileLyrics`, `ReconcileMediaServers`, and `SyncMediaServerPlaylists` in the Activity `metadata` filter.
- Hoisted `Recordings` + redirect-old-MBID lookups once per release group (sorted binary code-unit order) and pre-diffed `AlbumEditions` outside `"servarr:release-group-header"` while keeping `collectCatalogRedirects` cross-edition conflict validation.
- Blocked scheduled `root-scan` in `scheduler.ts` while `hasActiveArtistWorkflowJobs()` is true (manual **Run now** still runs immediately).
- Replaced `monitored_tracks AS MATERIALIZED` + 4 `COUNT(DISTINCT ...)` temp B-tree sorts in `library-stats-reader.ts` with a streaming co-routine (`GROUP BY`/`ORDER BY album_id, track_id` + `MAX(NOT EXISTS ...)`), and skipped warm background recounts in `LibraryStatsQueryService.getSnapshot()` while `sqliteWritePressure()` is true.

## [2.56.0] - 2026-12-28

### Added

- Exported `runAdaptivePool` (sharing `runManagedPool` with `runPool`) and `maxFilePassWorkers()` in `api/src/services/mediafiles/file-pass-pool.ts` for hardware-class-generic closed-loop AIMD background file-pass concurrency (starts at `1`, ramps `+1` every 3 consecutive fast completions `< 200 ms`, halves immediately on `> 1000 ms`, I/O waiters, SQLite write pressure, or active/pending imports).
- Exported `mediaIoLatencyEwmaMs()`, `mediaIoWaiters()`, `effectiveIoLimit()`, and `sqliteWritePressure()` on existing `SharedArrayBuffer` headers to adapt media-tier and DB-tier concurrency independently (including split-tier SSD `/config` + HDD `/library` hosts), while honoring explicit `quality.file_pass_workers` and `DISCOGENIUS_HDD_IO_LIMIT` overrides.
- Exported `EMBEDDED_AUDIO_COVER_PROFILE = "jpeg-420-q4-v1"` and added `coverResolution` + `coverProfile` to `AudioTagService.retagFingerprint()` (when `embed_cover` is enabled) so library-wide `RetagFiles` converges oversized embedded covers in one clean pass and skips them on pass 2.
- Added `CommandQueueManager.enqueueOrCoalesceRetagFiles()` (`RETAG_FILES_COALESCE_MAX_IDS = 2000`, atomic `WHERE status = 'queued'`, leaving `started` and scoped/optioned/described rows untouched) and migrated `unmonitored-file-settlement.ts` and `download-processor.ts` to coalesce queued `RetagFiles` batches.

### Changed

- Replaced OS/sysfs `/sys/dev/block/.../queue/rotational` probing and `ROTATIONAL_WORKER_CAP` with generic 2-tier AIMD adaptive concurrency across `ConvertLossless`, `BackfillReplayGain`, and `CheckFlacCompression`, and gated concurrent `RefreshArtist` runs on `!sqliteWritePressure()` in both `command-registry.ts` and `command-executor.ts`.
- Switched `prepareEmbeddedAudioCover` encoding to universal `-pix_fmt yuvj420p` and `-q:v` stepping `[4, 6, 8]`, removing any arbitrary byte passthrough cutoff: only `maxResolution === 'origin' && isJpeg && bytes <= EMBEDDED_AUDIO_COVER_MAX_BYTES` (`2 MiB`) passes through verbatim, while numeric caps (default `1200`) always derive deterministically from the untouched archival sidecar.
- Reused one prepared embedded cover per album (`{ coverPrepared: true }`) across evaluation, writing, and verification in `audio-tag-service.ts` and `audioUtils.ts`.
- Split `AcquisitionPlanningService.compute()` into read-only `preparePlan()` (outside `withSqliteWriteGate`) and no-op-skipping `commitPreparedPlan()`, added `replanMonitoredEditionsAsync()` with per-edition `AcquisitionPlanInUseError` deferral, and moved monitored-edition replanning out of `rematch-stored-release` (retaining `assertAcquisitionPlansQuiescent` inside the gate).
- Pre-flushed additive `recordingsToWrite` in chunk-25 gates before atomic edition swaps in `servarr:edition-tracks`, restricted atomic transactions strictly to editions needing redirect/reconcile/position-prep/recording changes, pre-checked `onlyFirstArtist` outside the gate, and lowered `artistsToUpsert` (`50 -> 25`) and `creditWrites` (`100 -> 25`) chunk sizes.
- Pre-resolved catalog, library, and existing-row lookups outside `withSqliteWriteGate` across all 4 `import:media-commit` sites (`prepareLibraryFileUpsert` / `prepareMediaFileWrite`), using `INSERT ... ON CONFLICT(file_path) DO UPDATE ... WHERE ... RETURNING id` with cross-library conflict guard.
- Unified `RetagFiles` progress on `PassProgress` with upfront scope count (`countScopeFiles`), monotonic %, `retagged/unchanged` counts, `files/hour`, `ETA`, and current album folder, and surfaced live `savedBytes` in `ConvertLossless`.

### Fixed

- Added a NULL-safe `IS NOT` change predicate in `ProviderTrackTagSupplementService.refresh()`, skipped queueing `EnrichImportedFiles` when nothing is enabled (`shouldQueueImportEnrichment`), and skipped the redundant second `AudioTagService.apply()` in `enrichImportedFiles()` when neither supplements nor embeddable lyrics changed.

## [2.55.0] - 2026-12-27

### Added

- Exported `computeAvailableCommandSlots` in `CommandExecutor` to reserve 1 `CommandWorkerPool` worker thread whenever a live `importPending` download handoff is waiting and no import is actively executing (`poolTotalWorkers > 1`), preventing background `RefreshArtist` bursts from starving imports and halting downloads.
- Created `.ignore` and `.plexignore` (`*\n`) markers inside `.discogenius-recycle` and custom recycle bins (`flag: "wx"`, skipped during purge/cleanup) and added `isRecycleBinPath()` filtering across compare/repair and playlist sync.

### Changed

- Moved `GET /health`, `GET /provider/auth-state`, and `GET /api/v1/status` database reads onto the `STATUS_READS` worker pool.
- Chunked `unmonitored-file-settlement.ts` move assignments to `<= 25` rows per `withSqliteWriteGate` call and moved physical recycle/unlink, extra-file, and leftover folder cleanup outside `withSqliteWriteGate` under strict `albumFolderLock -> hddIoPermit -> sqliteWriteGate` order.
- Split `nameArtistCredits` out of `servarr:release-group-header` and `servarr:artist-metadata` write gates and added a `WHERE` diff guard to `insertRelease`.
- Removed the blocking startup `countPendingLyricsFiles` scan and replaced `listPendingLyricsFileIds` with the 3-branch covering cursor `listPendingLyricsFilePage` (`idx_track_files_lyrics_state`, 0 heap reads).
- Paginated Jellyfin `listAudioItems` at `2000` items per request and switched Jellyfin playlist metadata/rename updates to read-modify-write `POST /Items/{id}` (`updateItemMetadata`) so API-key sync succeeds without `403`.
- Filtered disabled `Stereo`/`Spatial`/`Video` library roots out of media-server compare/repair and playlist sync (`enabledOnly: true`).

### Fixed

- Unblocked concurrent folder-scoped `ImportDownload` and `RenameFiles` during `ApplyCuration` by making `FileMutationJournal.hasPending({ ignoreLiveOwners })` and `ArtworkMutationJournal.hasBlocking({ ignoreLiveOwners })` skip live-owned intents (with cross-thread ownership tracking in `commitArtworkSidecar`), while global disk commands and abandoned intents remain strictly guarded.
- Aligned `DownloadQueue` `heldCount` / `stampHeld` with `idx_download_queue_unclaimed_provider` (`LOWER(COALESCE(provider, '')) = ?`, 0 heap reads) and replaced `config` `LIKE` scans for `download.offer_bug.` / `download.offer_failure.` with primary-key range seeks.
- Enforced `skip_single_versions` (`singleVersionsAreDuplicates`) and `unwantedUnitIds` cleanup in `unmonitored-file-policy.ts` while preserving stale-match, user-lock, and video-file guards.
- Allowed missing `remix`/`mix` qualifiers on same-place `gap <= 2000 ms` twins in `sameSongOnAlbum`, stripped MusicBrainz `part of ... dj mix` boilerplate in `statedOccasionOf`, and blocked dispreferred clean editions from outranking or `gap_fill`ing non-dispreferred same-release-group representatives.
- Fixed media-server playlist sync idempotency (adopting unmarked playlists after partial create/marker failure, deduplicating managed playlists), expanded followed-playlist track lookup across `loadCoverageUnitsForRecordings`, added `missing_since IS NULL` in `identified-files.ts`, added multi-disc ancestor + `isEditionOf` matching in `compareJellyfin`, and unified POSIX case sensitivity in `folder-mapping.ts`.

## [2.54.0] - 2026-12-27

### Added

- After switching catalog mode (online MusicBrainz vs. local MusicBrainz DB), Settings > Metadata Source shows a dismissible `MessageBar` reassuring that existing library data and manual choices stay intact and offering an optional **Refresh monitored artists now** button (no auto-flush or deletion).
- Deferred edition refresh notices on album pages now offer **Retry refresh**, **Re-evaluate plan**, and **Review editions** actions while keeping standing manual choices and imported file identities intact.
- Added `POST /api/v1/unmapped/suggest` with multi-disc grouping, Picard margin ranking, and loose-track lookup wired into `ManualImportModal`, plus shared `<QualityBadge />` local-file quality tooltips on `UnmappedFilesPage`.
- Added 2×2 `PlaylistCoverCollage` artwork and UltraBlur for library mixes on Discover.
- Added cross-thread `SharedArrayBuffer` live `FileMutationJournal` ownership tracking, active in-place tag undo guards, and `withDiskAdmissionCommand` so disk-admission waits report real command IDs instead of `0`.

### Changed

- Lowered `ROTATIONAL_WORKER_CAP` from `4` to `1` so spinning HDD pools run one background FLAC/maintenance stream at a time (manual `quality.file_pass_workers` overrides remain available).
- `yieldToPendingImports` now yields while an import is actively executing on a live lease instead of resuming mid-import after 30 seconds on busy disks.
- Heavy library file passes (`ConvertLossless`, `ReconcileLyrics`, `BackfillReplayGain`, `CheckFlacCompression`) now serialize to one active pass at a time without setting `isExclusive`.
- Cancelled scheduled tasks now apply their cancellation timestamp as a cooldown anchor so cancelling `ConvertLossless` does not immediately re-queue it on the next scheduler tick (manual **Run now** still starts immediately).
- Chunked `lyrics:reconciled`, `refresh-artist:search-miss`, and `provider-auth:stamp-held` writes to 25-row batches via `runGatedChunkedWrite` / `AUTH_HOLD_QUEUE_CHUNK_SIZE = 25`.
- Automatically retired unclaimed `DownloadQueue` waiting rows whose acquisition wait reason is definitively obsolete (`edition_unmonitored` or `offer_superseded`), keeping monitored `offer_refresh_required` and `offer_unavailable` rows visible and leaving claimed rows untouched.

### Fixed

- Fixed the live P0 AB-BA deadlock between `RenameTrackFileService.executeRenameFiles` and `retagUnderDiskAdmission` by enforcing one global lock order (`albumFolderLock -> hddIoPermit -> mediaFileLock -> sqliteWriteGate`), throwing on inversion, setting `diskScope: "folder"` with safe-point stop checks on `ApplyCuration`, `CurateArtist`, and `Housekeeping`, preventing `recoverAbandonedFileMutations()` from hijacking live intents, and fixing the `IMPORT_RESERVED` lane leak on dead import waiters.
- Added per-file `isCancelled` and `onBeforeFile` hooks in `reconcileLyricsBatch` so cancelling `ReconcileLyrics` stops promptly instead of waiting for an entire 100-file batch.
- Split `scan:root-review-file` ownership checks into indexed exact (`UNIQUE(file_path)`) and expression-indexed folded queries with `fs.promises.stat`, eliminating full table scans on `MetadataFiles`, `LyricFiles`, and `ExtraFiles` (0 `SCAN` nodes on 5.5 GB lab DB, `2.28 ms` cold / `0.04 ms` warm).
- Prevented `EnrichImportedFiles` and long background maintenance tasks from starving `RefreshArtist` (`shouldDeferCatalogHydration` ignores background maintenance and `shouldDeferBackgroundMaintenance` yields the last slot to queued hydration).
- Eliminated cold HDD heap reads in `GET /api/v1/stats` (`monitored_albums AS MATERIALIZED` covering scans + partial index `idx_track_files_artist_audio`), artist `/page` `wanted_groups` / `ranked_library_state` (`selected_quality` derived in JS, `library_classes AS MATERIALIZED`, `CASE WHEN` matched-release join skipping same-edition `SeekRowid`), and `ArtistTopTracks` (`library_meta` / `selected_editions` / `track_files` materialized CTEs with gated `idx_track_files_recording_id` lookup).
- Excluded `.discogenius-staging/` from unmapped discovery with `pruneReservedUnmappedFiles()`, backfilled filename `detected_track` + probed `audio_quality`, refused 0-byte/0-duration/corrupt audio in `/unmapped/suggest`, and deleted dead provider manual-import fallback code.
- Improved UI contrast and responsive layout across Discover, grids, Top Tracks (`showCover` + `showArtist`), compact phone margins (`8px`), `playerEdge` z-index (`35`), consistent 6 cards/row on Full HD, and light-mode `SeekBar` waveform contrast (`0.50 -> 0.60`, gated >= 3:1 in both themes).

## [2.53.0] - 2026-12-26

### Added

- `Housekeeping` now reports monotonic durable progress (`2 -> 4 -> 6 -> 8 -> 10..100`), yields cooperatively to the event loop, and honors cancellation/timeouts across all pre-maintenance and runtime-maintenance phases without swallowing cancellation errors.
- Restart-safe relocation of merged video `MediaCover` cache folders (`Videos/{fromId}` -> `Videos/{toId}`) via pending intents in `config` (zero schema changes, merge-chain collapse `A -> B -> C`, atomic rollback, destination-absent / live-recording / `ArtworkSources` / symlink / `EBUSY` safety, never deleting covers).

### Fixed

- `writeMetadataWithCover` and `AudioTagService.applyToStagedFiles` now prepare bounded JPEG derivatives using `metadata.album_cover_resolution` and `EMBEDDED_AUDIO_COVER_MAX_BYTES` (2 MiB) across FLAC, MP3, M4A, OGG, and Opus without ever mutating original sidecars; fixed `Math.floor` off-by-one rounding (`1700x1700` -> `1200x1200`), removed the redundant recursive self-call in `compareEmbeddedAudioCover`, and dropped `extname` from the container-independent embedded-cover cache key.

## [2.52.0] - 2026-12-26

### Fixed

- Eliminated full table scans on `MetadataFiles`, `LyricFiles`, and `ExtraFiles` during `metadata-backfill:file` and `import:file-record` by adding partial `WHERE ... IS NOT NULL` lookup indexes (`ensureExtraFileLookupIndexes`).
- Added a `WHEN` guard to `trg_trackfiles_canonical_fks_ai` and `trg_trackfiles_canonical_fks_au` so populated `TrackFiles` rows skip redundant follow-up `UPDATE`s (existing databases upgrade automatically).
- Removed synchronous `fs.*` calls and redundant sidecar rewrites inside `import:file-record`, wrapped `import:file-record` and `metadata-backfill:file` in single transactions, pre-warmed `warmCaseSensitivityCache` before `import:media-commit`, and replaced `fs.statSync` + ungated `UPDATE TrackFiles` in video-thumbnail backfill and upgrade conform with async `readLibraryFileStat` inside `withSqliteWriteGate`.
- Skipped redundant initial `command:heartbeat` DB lease renewal when `claimForExecution` just stamped a fresh lease (keeping IPC heartbeats immediate).
- Eliminated slow read-worker `Tracks WHERE mbid IN (json_each)` lookups by passing preloaded track rows and integer `album_edition_id` lookups (`idx_tracks_edition_recording`).
- Replaced `SCAN DownloadQueue` payload reads in upgrade counts and `nextMissingRank` with partial index `idx_download_queue_upgrades`, and removed per-batch `json_each CROSS JOIN Recordings` queries in `refreshListenerCounts` via in-memory diffing.

## [2.51.0] - 2026-12-26

### Added

- Configurable backup retention (`GET/POST /api/v1/config/backup`, Settings on Backups page) with safer defaults (`retention_count = 3`, `retention_days = 30`), protecting the newest and any restore-queued backup while cleaning stale `.db.partial{,-journal,-wal,-shm}` files.
- Non-blocking `GET /api/v1/system/status/storage` breakdown (database + WAL/SHM, backups + partials, and `media-cover` originals vs 250/500px proxies; archival library covers stay separate) rendered in Fluent UI v9 on System > Status.
- Deferred edition refreshes now persist `refresh_deferred_reason` and `refresh_deferred_at` on `AlbumEditions` (cleared automatically once the edition refreshes normally) and surface a concise warning `MessageBar` on the album page without deleting files or substituting providers.
- Music video imports now queue a batched Plex artist refresh (matching MusicBrainz ID first, then exact case-insensitive title with no conflicting MBID) via the existing 30s media-server debounce timer, even when videos live outside Plex music roots.
- Health issue `files.damaged` on System > Status links directly to `/settings/monitoring`.

### Changed

- `MoveArtist` now runs asynchronously with `fs.promises`, batched `readLibraryFileStat` checks, bounded 25-row write-gated transactions with event-loop yields, and reverse-order chunk rollback on failure.
- Reduced live-measured SQLite write-lock holds on `listener-counts` (chunked via `runGatedChunkedWrite`), `servarr:artist-albums`, and `credited-release-groups` (diffed outside the write gate with hoisted SQL writers and 25-row chunks).
- Clarified UI copy across Library, Tasks, Monitoring, Artist, Activity, and bulk maintenance dialogs so **Check Upgrades** clearly means acquiring higher-quality media from providers while **Scan Folders** reconciles disk inventory and sidecars (without rewriting tags or downloading upgrades).
- Tightened Fluent UI v9 responsive layout, empty/loading/error states, and narrow-screen wrapping on Tasks and Backups pages while preserving existing material tokens.
- Consolidated remaining duplicate `parseJsonObject` helpers in `download-wait-queue`, `organizer`, `media-cover-service`, and `refresh-artist-support` onto `api/src/utils/json.ts`.

### Fixed

- Hardened embedded tag, artwork, HLS artwork, NFO, lyric sidecar, playlist, and artwork-followup writes with crash-safe atomic temp + `fsync` + `rename` + directory `fsync`, full-write short-write checks, mode preservation, `COPYFILE_EXCL` on TagLib working copies, and cleanup on error; wrapped `carryMediaTags` FLAC writes in `rewriteMediaCopy` and deleted duplicate `writeFileInPlace` / `durableWrite` helpers.
- Fixed `copyAndCheck()` backup worker race where the audit posted before the worker closed the target file and exited.
- Closed remaining canonical-vs-provider fallback leaks outside tag builders (`library-scan-metadata-match`, `library-files`, `library-bulk-actions`, `manual-import-service`, `library-metadata-backfill`, `organizer`) and ensured local `TrackFiles.quality` precedes provider capability on top tracks while preserving gated `provider_catalog` video fallbacks.
- `capPathComponent` now preserves trailing spatial suffixes (`[Dolby Atmos]`, `[360 Reality Audio]`, `[Spatial]`) alongside MusicBrainz IDs, and inline `-video.mp4` paths stay within 255 UTF-8 bytes without losing the `-video` suffix.

## [2.50.0] - 2026-12-26

### Added

- Followed playlists sync directly to Plex and Jellyfin through their APIs (marking managed playlists via description/overview so user playlists are never touched).
- Album pages show a collapsible "Why other services weren't chosen" disclosure with structured provider rejection reasons and curation outcomes.
- Settings > Monitoring adds an explicit "Use recycle bin" toggle (off deletes permanently at once, on shows cleanup days) and an optional custom recycle bin folder, matching Lidarr's model.
- System > Status shows the active metadata mode (*MusicBrainz metadata through Servarr* or *Local MusicBrainz database*) and warns when unrepairable damaged files remain; "Upgrade existing files" replaces damaged files once a provider offer exists.

### Changed

- Track and album API responses, video tags, NFO files, and audio tags now read canonical MusicBrainz `TrackArtistCredits` and `RecordingArtistCredits` directly, matching audio tagging and removing provider metadata `COALESCE` fallbacks for canonical title, duration, ISRC, UPC, and release date fields (while keeping allowed supplements such as copyright, ReplayGain, peak, and artwork).
- On a phone, the artist and album of a track stay on one line (also on playlist tracks), and a track you have shows the quality of your file instead of what the service offers.
- Activity, Tasks, and Queue share one progress-status contract (rounded percentages only when totals are known, durable counts, indeterminate bars otherwise), and Settings > Metadata Source moves verbose host/port transport details into a help popover.
- Blocked queue items distinguish "Edition is no longer monitored" and "Offer was replaced by another provider" from genuine "Waiting for an available offer".
- `GET /api/v1/command` supports bounded `liveLimit`/`liveOffset`/`type`/`status` filtering with `X-Live-Total-Count` and runs off the main event loop via `runRead`; read workers are split into isolated status, page, and heavy lanes.
- `GET /api/v1/system/status` caps `sqliteWriteLock.byLabel` to the top 25 labels unless `?verbose=1` is requested.
- Removed unused dead code (`cards/index.ts`, `commands/handlers/index.ts`, `WarningBadge.tsx`), consolidated shared JSON parsing helpers, and fixed both pre-existing ESLint warnings.

### Fixed

- Prepared catalog, credit, provider-release, and album-offer diffs outside `withSqliteWriteGate` and bounded dynamic write-lock labels, eliminating multi-second write-lock stalls and SAB label exhaustion during full-library refreshes.
- Moved cover/sidecar SHA-256 hashing and `path-utils` case-sensitivity disk probes outside SQLite write gates, removed all `fs.*Sync` calls from API routes, and moved `/api/v1/search` local SQLite queries onto `runRead`.
- Eliminated N+1 queries and duplicate scans in `GET /api/v1/queue`, `GET /api/v1/artist/:mbid/page`, playlists, library mixes (keeping round-robin fairness across batches), and cold `/api/v1/stats`.
- An album that a service took down (404) counts as unavailable at once and clears back to available when the service lists it again.
- Stereo-only library imports now hard-reject spatial/Dolby Atmos files even when stereo tracks succeed in the same album.
- Video imports verify container/stream readability via `ffprobe`, and catalog video dedup bridges exact-title non-live MusicBrainz/YouTube entries up to 20 s apart (e.g. Bastille *Bad Blood*).
- Unrepairable decode failures during FLAC conversion record `damage_reason`/`damaged_at` instead of looping forever; transient `ffprobe` timeouts/empty JSON retry once cleanly; leftover MP4 brand tags (`MAJOR_BRAND`, `MINOR_VERSION`, `COMPATIBLE_BRANDS`) are stripped during FLAC conversion.
- Apple Music downloads serialize access to the shared `config.yaml` file.
- Storing listener counts writes in small steps so other work is not stalled on a slow disk.
- Fixed Artists table header alignment, `CompletionProgressPill` contrast (3.3:1 to 10:1 in light mode), invisible `DownloadedBadge` checkmark in light mode, Discover album cover proxy consistency, and the Monitoring silent override that re-enabled the recycle bin when turning on "Remove unmonitored files".
- Fixed a missing `idx_artist_top_tracks_recording` index in standalone projection schema creation.

## [2.49.0] - 2026-12-25

### Added

- "Upgrade existing files" also replaces a file that holds other music than its track, such as a long version cut short
  or a performance by somebody else, once a service has the right one. A file from a source that still counts as that
  recording is left alone.

### Fixed

- Featured artists and duet partners were missing on many tracks, and some duet albums named the wrong singer: when an
  album was first seen, all its songs got the album's artist. With a local MusicBrainz every track now gets the credit
  MusicBrainz prints for it, and with the online catalogue the track's own first artist. An artist's next refresh
  corrects what is stored, without rewriting the tracks. Tags follow with the next retag.
- Top Tracks and sorting songs by popularity used old numbers of several services on different scales, which put a remix
  of "Pompeii" above "Pompeii". Songs now go by their number of listeners on ListenBrainz, as artists and albums already
  did, and are asked for at each refresh of the artist.
- A classical album by other performers could stand in for yours when the service names the composer too. Matches with
  music by somebody else are now looked for every day instead of once after an update.
- Searching the songs of a large library read every match from the disk to put them in order.
- A pause you chose yourself no longer shows as a warning on the status page.

## [2.48.0] - 2026-12-25

### Added

- System > Tasks: pause everything Discogenius does by itself, such as refreshing, curation, conversion and maintenance,
  for example to give the disks of a NAS a quiet evening. Running work goes back in the queue and continues when you
  resume, also after a restart. Downloads keep their own pause.

### Fixed

- Cancelling "Store lossless as FLAC", the lyrics pass, "Measure ReplayGain" or "Check FLAC compression" stopped it in
  the middle of a file. It now finishes that file first.
- Opus files imported by older versions had no duration or bitrate in the library. A scan now measures them.
- The library's counts could lag behind for some seconds on a small library, right after Discogenius started.
- A clean album was kept next to the explicit one because "clean edit" was read as a shorter version of the song.

## [2.47.0] - 2026-12-25

### Added

- A full-screen player: tap the player bar. On a phone the cover, title, seek bar and buttons fill the screen, with the
  lyrics or what is next in place of the cover; on a wide screen they stand beside it. It takes the colours of the song
  that plays, and the back button closes it.
- Settings > Appearance: draw the seek bar as bars or as a curve.

### Changed

- On a phone the player bar is one row: cover, title, play and next. Tap it for the rest.
- The background of a cover has its colours where the cover has them, is darker towards the corners in dark mode, and
  calmer in light mode.
- The accent colour is chosen apart from the background, so a small coloured detail can give a muted cover its accent.
  Accents keep more of the cover's own colour; a red became salmon.

### Fixed

- A black-and-white cover got a bluish background.
- An open page asked for its list and the library's counts again at every change. While the whole library is refreshed
  that kept a slow server busy with the same questions for hours. It now rests ten times as long as the last answer
  took. What you change yourself still shows at once.

## [2.46.4] - 2026-12-25

### Fixed

- 2.46.3 also left out compilations with the artist on the cover when MusicBrainz credits only some of the tracks to them,
  such as boxes of an orchestra where most tracks name the composer. An artist on the cover now counts for the whole
  release, except for the songs of somebody else on the cover.
- A popular track played a remix. Top Tracks ignored everything between brackets, so "Titanium (Future Rave remix)" was
  put under "Titanium", and the player took the file it liked best. A remix, live or extended version is now a track of
  its own, and each popular song is listed once, with the file of that song.
- "Previous" in the player was grey at the first song of a list. It now starts the song over, or goes to the previous
  song during the first three seconds. Media keys and headsets do the same.
- Opening the lyrics moved the player's buttons and seek bar.
- On a phone the name of a button stayed over the page after a tap.

### Changed

- Lyrics start at the top of their panel, the current line stands out more, short pauses no longer get a line of their
  own, and the text stays where you scrolled it for five seconds.
- "Up next" shows covers.

## [2.46.3] - 2026-12-25

### Changed

- On a compilation only the songs of the followed artist count. One duet on somebody else's greatest hits, or one track
  in a DJ mix, brought in the whole release for the songs of others. It now only comes for a song of the artist that is
  nowhere else. An artist's own DJ mixes stay complete.
- A single or EP goes when a compilation that has to stay has all of its songs. Albums always stay.

## [2.46.2] - 2026-12-25

### Changed

- An album that curation leaves out says on which albums its songs are. It named one album as the replacement, also when
  its songs were spread over several.
- Turning on music videos looks up only the videos of the artists that are up to date. It refreshed every followed artist
  completely, which takes a day for a library of 600 artists.

### Fixed

- When Apple Music refused a search for a moment, a refresh went on as if the artist was not there, and the artist had no
  albums from Apple Music until the next refresh. It now waits, as it already did for the albums.

## [2.46.1] - 2026-12-25

### Fixed

- The Discover page jumped each time a list came in. Every list now keeps its place while it loads.
- With "Remove unmonitored files" on, a compilation that curation left because its hits are on an own album kept those files.
  They now follow curation: the copy goes, or fills the album when that has none.
- A song that some editions call "rerecorded" and others do not was taken for the original.

## [2.46.0] - 2026-12-25

### Changed

- Curation counts songs instead of releases. A song that is missing now comes from the release that repeats the fewest songs
  you already have, where it used to be the choice with the fewest releases: a box of a hundred songs won from two small
  albums. "As few albums as possible" still counts releases.
- "Live", "Remixes" and "Demos" under Settings > Filters now also count for single songs. With Live off, a compilation or a
  single is no longer kept for the one live song on it, and an edition without a bonus concert is preferred.

### Fixed

- MusicBrainz has a recording of its own for nearly every compilation a hit was put on. One that says nothing about its
  version and has almost the same length is now the song of the artist's own release, so it is no reason to keep that
  compilation.
- One place on two editions of an album is one song, also when MusicBrainz has a wrong length or spells the title in another
  way. Both editions were kept for it.
- A song with "live", "cover" or "mix" in its name, such as "Who Wants to Live Forever" or "Cover Me", was taken for such a
  version. Its concert version then counted as the same song when the two are as long.
- A live version of exactly the length of the studio version counted as that studio version when some edition of the album has
  it as a bonus, so it could be left out.
- An extra edition of an album went on being kept for bonus songs that a chosen compilation has as well.
- Two artists on one album could each keep an edition of it, while one of the two had everything.

## [2.45.2] - 2026-12-25

### Changed

- Missing albums wait for their download in the order they are listened to, so the music that matters most is there first
  when the queue is long or the disk is nearly full. It was the newest first. An album that came out in the last month
  goes to the front of the queue; it used to join at the end, behind thousands of others.

### Fixed

- When MusicBrainz links a track to another recording, the file and the stored matches of that track go along. The file
  counted as missing music and was downloaded again.
- One such match stopped the clean-up that drops albums by another artist. It now goes on to the end.
- A single that is a remix, a live or an acoustic version no longer stands in for the song itself. The services often write
  "(… Remix)" on the single and not on its track, so "Runaway (Weird Genius Remix)" was downloaded as "Runaway". What is
  stored is looked at again once, on your own server.
- An album folder with only a cover or lyrics left in it goes when unmonitored files are removed.

## [2.45.1] - 2026-12-25

### Changed

- YouTube Music answers for an album in one or two questions instead of one per track. It was the slowest part of
  refreshing an artist: two minutes for 36 albums, where the other services need seconds.
- The log no longer has seven lines for every list read from TIDAL. They were a third of all lines.

### Fixed

- An album at YouTube Music has its songs. Where a song has a music video, its page links to the video, and that was
  downloaded instead: the sound of a video, often with an intro and of another length.
- Albums at Deezer are recognised by their barcode, as at TIDAL and Apple Music. Deezer names it on the page of an album
  only, where it was not kept, and it can be asked for an album by barcode too. That tells albums of one name apart:
  Santana went from 46 albums at Deezer to 70, Johnny Cash from 151 to 198.
- Downloads and the pause button work right after a start. They waited for a clean-up of the download folder, which the
  daily housekeeping does as well.
- The numbers per artist are counted before the database is locked for writing. On a slow disk that counting took over a
  minute, and everything that wanted to save something waited for it.
- An edition that is no longer chosen leaves the download queue too. It stayed there and could never start.

## [2.45.0] - 2026-12-25

### Changed

- Pages without artwork of their own take the background of what is playing. That was off by default and hard to find.
  Under Appearance the colours of the page and of what is playing are now two switches, both on.
- Play, pause, previous and next are filled in the whole app, and take the accent colour under the mouse. Play was an
  outline and pause was not.
- Turning on Dolby Atmos no longer refreshes every artist. The Atmos editions come with the albums, so they are known.

### Fixed

- An album by another artist with the same title no longer stands in for the real one: covers without "karaoke" or
  "tribute" in their name, and another orchestra or soloist playing the same work. The artists a service names must be
  on the album in MusicBrainz, unless the barcode is the same or all tracks of an album have the same length. Matches made before are dropped once, at the first start.
  Files that came from such an album stay, and are listed by `/api/v1/retag/derivative-sources`.
- Every refresh reads the artist's own list of albums at a service. It was skipped for two months once any album of
  theirs had a match there, also one found by its barcode, so albums like Lou Reed's "Transformer" stayed unavailable.
- Apple Music shows all albums and videos of an artist, not only the first hundred. David Guetta has 554 there.
- Apple Music names the artists of an album and a track, so an album by somebody else is recognised there too. Matches
  that were stored without an artist are looked up once, when their artist is refreshed.
- A match that is refused at a later refresh is dropped then. It stayed until the next change of the matching rules.
- A library that is turned on follows the artists you already follow. Dolby Atmos stayed empty for all of them.
- Two editions of an album that call a track the same, at the same length, count as one song also where MusicBrainz
  writes the recordings differently ("You Sent Me Flying (Cherry)" and "You Sent Me Flying / Cherry", "Rumbleseat" and
  "Rumble Seat"). Such an album was kept twice for one title.
- A compilation leaves when an artist's own releases have all its songs, also when one of them is only on a single. The
  single could not be replaced by a compilation and the compilation not by a single, so both stayed.
- With stereo and Dolby Atmos both on, an album was searched for twice at every service with the same question.

## [2.44.0] - 2026-12-25

### Added

- The seek bar of the player has the shape of the song: high where it is loud, low where it is quiet. This works for
  songs in the library; previews keep the plain bar.

### Changed

- The popular tracks of an artist go by the same popularity as the track list. They were calculated again from all
  services after every refresh and up to three times per download, which was the heaviest question for the disk.

### Fixed

- The list of artists reads a third of what it did: it sorted all biographies along, and looked every artist up twice.

## [2.43.1] - 2026-12-25

### Fixed

- Queue and History show the quality of the download itself. They showed the best the service has of that album, so a
  stereo download could read "Dolby Atmos". The first page of History also reads a tenth of the disk.
- A library scan and an artist refresh no longer open every track. They read the lyrics tag of each file each time,
  although the lyrics pass keeps track of that. A lyric file that is gone is still put back.
- A scan checks in one go whether files are in the folder of their edition, instead of file by file.

## [2.43.0] - 2026-12-25

### Added

- Lists of tracks show the cover of each track and a picture of the artist: on playlists, on Discover and among the
  tracks of the library. On a phone the artist stays under the title.

### Changed

- The player is part of the frame around the page: it runs over the full width, with the cover at the far left.
- Cards have the same size on every page. The library showed five in a row where Discover showed five and a half; the
  size of a card now follows the width of the page, and a row that scrolls still shows part of the next card.
- Pages have a smaller margin on a phone.
- Discover, and one playlist of Discogenius, open without making all other lists first. The menu no longer waits for the
  health check either. On a busy hard disk both took up to a minute.
- Counting the tracks you have of the albums on a page reads half as much of the disk.
- Albums and tracks are read in smaller steps, and the next step starts sooner while you scroll.

### Fixed

- An open page no longer blocks the others on a busy server. It asked again at every change before the last answer was
  there; those questions piled up, and with Tasks open an album list could take a minute.
- Accent colours made from artwork are readable. In dark mode the progress of the player and other filled controls were
  nearly as dark as the page, and dark covers gave a grey accent instead of their own colour.
- The text on a cover while its album is downloading was black on dark in dark mode.
- Tasks no longer says that nothing is running before that is known, and names the album whose new files are being
  completed instead of an internal name.

## [2.42.2] - 2026-12-25

### Changed

- Refreshing an artist leaves the download plan of an album alone when the service still reports the same album. It was
  thrown away and made again each time, and an album that was being downloaded could not be refreshed at all.
- When you choose the album for unmapped files yourself, the files are matched to its tracks by the same rules as a scan
  of the library. It had rules of its own, and left more for you to fill in. The disc number now counts too, so the
  "Intro" of disc 1 and disc 2 are not swapped.

### Removed

- Three tasks under System that only started another one: Refresh all artists, Rescan all folders and Download missing
  (force). They are in the menu of the library and on the Missing page.
- Server addresses that the app never called, and about 4,600 lines of code that nothing used any more.

## [2.42.1] - 2026-12-25

### Added

- An empty library offers to scan the music folder, for who has music already. Folders that could not be placed before
  the artist was known are looked at again once it is; that took a second scan, a day later.

### Changed

- Refreshing an artist does nothing for what did not change. Every stored album of every service was written again and
  its download plan was made anew, and the credits of all its tracks were read again.
- When MusicBrainz changed one thing about an album, such as a vote, only that is written. All tracks, recordings and
  credits of all its editions were written again, which held up the rest of the app for seconds on a hard disk. The
  same goes for a service's album whose track list is fetched again.
- Matching a box set takes a fraction of the time, and the app no longer waits for it.
- Refreshing an artist with thousands of albums, such as an orchestra, takes minutes instead of an hour. Every album of a
  service was compared with the whole catalogue from scratch; meanwhile Apple Music and YouTube Music gave up waiting,
  and every other task was held up too.
- The size of an artist on disk is added up without opening every file record.
- Labelling and renaming the whole library look up the files of one folder directly. They read every path in the library
  again for each album, cover and lyric file; an import did so for its sidecars.
- Saving a cover beside the music no longer goes through every cover in the library, which stopped the app for seconds.
- Search results use the whole width, so long album titles are cut off less.

### Fixed

- A file named "Flaws (acoustic version)" is no longer taken for the studio track "Flaws", or left out of its own album.
  "(... version)" was removed from the title of every file, as Lidarr does, also where the album has a track by that name.
- Refreshing an artist looks at the unmapped files of that artist again. It scanned the folder but left them waiting for
  the daily scan, also when the refresh brought the album they belong to.
- Asking for a track without a connected service did nothing. The app now says to connect one first. It also says so when
  a track or album has to be looked up at your services before it can download, or when there is nothing to download
  in what you selected.
- System status listed the TIDAL downloader twice, and warned about a missing TIDAL sign-in also when you do not use TIDAL.
- An address opened in a tab started at the place where another page had been scrolled to.
- Files without tags are recognised by their sound in one question to AcoustID, which also knows the title and length.
  Discogenius asked MusicBrainz for each possible recording as well, one a second, and when MusicBrainz was busy the file
  stayed unknown. When several recordings fit, the one that most people sent in comes first.

## [2.42.0] - 2026-12-25

### Added

- Settings, Media management: how much disk space stays free (10 GB at first). With less, downloads and conversions to
  FLAC wait, the queue says so, and they go on by themselves when there is room again.

### Fixed

- Apple Music allows few searches. After a refused one, Discogenius asked Apple nothing at all for a minute: track lists,
  tags and previews waited, and looking albums up by barcode was skipped until the next refresh. Only searches wait now.
- When Apple Music does not answer, Discover keeps its last known playlists instead of leaving them out for ten minutes.
- An empty music file that a scan removed stayed in the list of unmapped files.
- One track that Deezer does not deliver in your country no longer fails an album that is downloaded track by track.
  The other tracks are kept, and the missing one is looked for elsewhere.
- An album that is downloaded track by track goes on where it stopped after a pause or a restart. It started over, and
  one track that by then came from another source made the import of the whole album fail.
- YouTube Music has surround sound for some songs. Discogenius took that as the best quality, and then refused the whole
  album because it is not stereo. It now takes the best stereo sound.

## [2.41.0] - 2026-12-25

### Added

- **Popular this week and Discover weekly.** Two new playlists that you can follow. The first holds what ListenBrainz listeners play most, at most two tracks per artist. The second has one well-known song each of fifty artists near to the ones you follow, never of an artist you follow already.
- **Play a playlist.** A playlist has a play button, and so does each of its tracks. Your own files play from your library; tracks you do not have come from the service, or are looked up by artist and title at the services you connected (TIDAL plays the whole song, Apple Music and Deezer 30 seconds). The page takes its colours from the cover, as the page of an album does.
- **Popular playlists from Deezer**, next to those of TIDAL and Apple Music. The mixes that YouTube Music makes for you are shown too, and all playlists of a row on Apple Music's start page instead of only the first.

### Changed

- **Discover and Playlists are one page, at the top of the menu.** Playlists are no longer grouped by what each service calls them, but by what they are: the ones you follow, mixes from your library, made for you, yours at the services, and popular ones. Every card says which service has it. Popular tracks are new on the page, and artists have a picture. Missing and Unmapped files moved to the Library section.
- **Albums are found by their barcode.** To see whether TIDAL and Apple Music have an album, Discogenius searched for its title, and both allow few searches: TIDAL about two a minute. It now asks for the barcodes from MusicBrainz first, 20 or 25 in one question, and only searches for what is left. This also finds albums that a search missed, and the albums of an artist for whom MusicBrainz links to the wrong page: Santana went from 13 to 59 albums at TIDAL. MusicBrainz through Servarr has no barcodes, so this needs a MusicBrainz database of your own.
- **Favorite tracks have a cover and say how many there are.** A service where you have none is left out, instead of opening on an empty list.

### Fixed

- **Storing tracks, albums and files writes less.** Nine database indexes repeated another one, and every stored track wrote them all. They are removed once at the first start; on a large library they took 300 MB.
- **Converting Apple Music files to FLAC no longer loses music.** Apple serves some lossless audio without an end marker. ffmpeg leaves such a piece out, 0.1 second each, and reports success, so the FLAC was a little shorter and the check afterwards did not see it. Discogenius now puts the markers back, in new downloads and before a conversion, and refuses a conversion that would leave anything out. In Plex and Jellyfin, which also use ffmpeg, these were short dropouts.
- **A damaged file no longer gets into the library.** Every downloaded or manually imported track is played from start to end once, without sound. A FLAC or M4A file that was cut off is refused, also when its length looks right. The rest of the album is imported, History says which track is missing, and a good copy that you have is never replaced by a damaged one.
- **Unmapped files says what a file is.** A file without tags gets the title from its file name, so `08 - Teach Me Tonight` is no longer "Unknown track", and is recognised when other tracks of the album are next to it. The quality has the same badge and description as in the rest of the app: AAC no longer has a bit depth, surround sound is only called Dolby Atmos when it is, and nothing is guessed for a file that cannot be read. A damaged file says so.
- **An empty music file is removed during a scan**, to the recycle bin when you use it, with a line in the log. A track whose file turned out to be empty is wanted again.

## [2.40.0] - 2026-12-24

### Added

- **A followed playlist can download by itself.** On the page of a playlist that you follow, choose Auto-download: download new tracks of artists you have, or also monitor the artists you do not have yet. Off by default. Every track is asked for once, so music that you remove stays away.

### Fixed

- **The queue status no longer waits for a slow page.** On a busy hard disk the library statistics can take a minute, and everything that every screen keeps asking for waited with it. That has its own thread now.
- **A single track from a playlist downloads without a search.** When no other source was known, Discogenius looked up the whole artist again and could still say that no service has the track. It now takes the track that the playlist names.
- **A double album whose track numbers occur twice can be downloaded.** TIDAL and YouTube Music list some of those as one disc that counts from 1 twice. Discogenius stored no tracks of such an album at all, so it was never a source.

## [2.39.1] - 2026-12-24

### Fixed

- **Less reading from the disk while refreshing and importing.** To compare albums, Discogenius read every track of every edition of an artist, up to three minutes on a slow hard disk. It now reads only the tracks with an ISRC code, from a small index. A count of all files of the artist after every import (up to 26 seconds) is gone; nothing used it. The list of files from karaoke and tribute releases no longer stops the app while it is made.
- **A song that Apple Music lists but does not play comes from another service.** Such a song is greyed out in Apple's own app. Discogenius saw it as available, so the album kept its place at Apple Music, failed three times per attempt, and came back in the queue again and again. A service that does have the song was not chosen. This works the same for TIDAL, and the song counts again as soon as the service plays it.
- **Refreshing an artist no longer waits for TIDAL's search limit.** Once TIDAL refuses a search it allows about two a minute, and the refresh waited for each of them: an artist with fifty albums that TIDAL does not have took half an hour. The refresh now goes on, and the albums that were not searched for have their turn at the next refresh. Albums in your library, and albums that no service has yet, go first.

## [2.39.0] - 2026-12-24

### Added

- **Mixes from your own library.** Playlists now has a weekly mix, the new music of the last months and a mix for each of your largest genres. A mix takes one popular song of every artist before anyone gets a second one, and changes every Monday. Follow one to play it in your media server.
- **Artists you may like.** Discover suggests artists that ListenBrainz listeners play together with the artists you follow, and says which ones. Every week it looks at another part of the artists you follow.

### Fixed

- **A karaoke or tribute version no longer stands in for the real song.** New ones were already refused, but matches from before that stayed. In a library of 610 artists that was 1,572 matches and about 70 files, such as *Uptown Funk* and *Give Me Everything* by a cover band. After the update these matches are dropped once. An artist's own covers and karaoke albums (Postmodern Jukebox, Taylor Swift) are no longer refused.
- **No song from another album because that album is "explicit".** With "prefer explicit" on, one song could come from a compilation that is explicit for a different song. *Making Movies* was then downloaded from two albums on Deezer, although TIDAL has it in Hi-Res. Whether a track itself is explicit is now also read from Deezer, Apple Music and YouTube Music.
- **An artist gets the right page on every streaming service.** The first artist with the same name was used, so Van Morrison and Sam Smith were a namesake with two albums, and all their other albums had to be found one by one. The page that MusicBrainz links to now goes first, and where pages differ, the one with most of the artist's albums stays. A page that you linked yourself always counts too.
- **Searching TIDAL no longer holds up the rest.** TIDAL allows far fewer searches than other requests. Every refused search also stopped all downloads and track lists for half a minute; now only searching waits. A search for an album that a service does not have is remembered, also after a restart: a week for a new album, two months for an old one.
- **The queue stays quick while a lot is downloading.** Every change in the queue started a new count while the previous one was still running, so on a slow disk they piled up. There is now one running and at most one waiting.
- **The app no longer stands still while it counts its tasks.** With hundreds of artists waiting for a refresh on a slow disk, one count stopped every page for up to 18 seconds.
- **A sign-in no longer reads the whole download queue.** Every time a service accepted the login, all waiting downloads were read to see whether one was held for it. With thousands of them that took up to a minute and a half on a hard disk.
- **Lyrics are found faster, and for more tracks.** Looking for lyrics on another edition read every track of the artist. It now looks at the same recording and at songs with the same title, also when that edition is a compilation of various artists.
- **An artist refreshes when MusicBrainz moves a track you have.** Splitting one disc into two (Peter Gabriel, *o\i*) stopped the whole artist. The file now follows its recording to the new place. When that is not certain, only that edition waits.
- **A failed download shows its real error.** When every track failed and part of the album was already there, the message said that tiddl had finished without files, also for a Deezer album.
- **One image no longer makes the whole app "unhealthy".** The status page said that tasks wait, while an image that changed during its replacement stops nothing. It is now a warning, and the most common cause, a cover that an import had already moved into its album, no longer counts.

## [2.38.0] - 2026-12-24

### Added

- **One folder for stereo, Dolby Atmos and music videos.** Give two or all three libraries the same folder under Settings, Media management. A Dolby Atmos file is then called `01 - Song [Dolby Atmos].m4a` and stands next to `01 - Song.flac`, each with its own lyrics. The libraries stay separate in the app, so you can go back to separate folders at any time: choose them, and rename the library. Covers and `.nfo` files are then copied, so that each folder has its own. Before, a scan of the library stopped when two libraries had the same folder.
- **A wide background in the artist folder.** `fanart.jpg` is saved next to `folder.jpg`, where Jellyfin and Kodi
  look for it. The setting "Pictures in artist folders" covers both.

### Fixed

- **The queue shows what a download brings in.** An album that Apple Music has in stereo and in Dolby Atmos had the stereo label, also when it was the Atmos version for your spatial library. It looked as if the same album was in the queue twice. It now also says which edition it is, and an album keeps its label when curation picks another source while it waits.
- **YouTube Music with a Premium account** has the label "Normal" under Streaming services instead of "Low": it delivers 256 kbps.
- **Refreshing all artists yourself refreshes all artists.** The task skipped every artist it had looked at in the past days, without saying so. Your own request now always goes through, as in Lidarr; the daily check still only takes the artists that are due.
- **YouTube Music: all albums of an artist.** Discogenius saw at most ten albums and ten singles of each artist, and searched for the rest by title. It now reads the whole list: 97 releases instead of 48 for Bastille. An artist with a hashtag in the biography no longer fails.
- `GET /api/v1/command` stopped the app for seconds on a large library, because it read every finished task to show the last fifty.
- **Importing an album no longer waits on a count.** After each album Discogenius read every track it knows of that service to count the ones on the album: 25 to 90 seconds on a busy hard disk.
- **Fewer albums with a missing track.** MusicBrainz sometimes has one recording twice, and a service is matched to only one of them. A track without a source now uses the other one, if it is surely the same music and just as long. On a library of 610 artists: 2,190 more tracks in 664 albums.
- **A live recording is recognised by its track title.** MusicBrainz often writes "(live at the Royal Albert Hall)" on the track and not on the recording. Such a recording could count as a duplicate of the studio version.

## [2.37.0] - 2026-12-24

### Added

- **Choose the codec of your music videos.** Under Settings, Music videos: H.264, VP9 or AV1. It counts when a video comes in several codecs at the same resolution, which only YouTube Music offers; TIDAL has H.264, and Apple Music HEVC above 1080p. H.264 is the default, because it plays on every device. At the same resolution and codec your order of services now decides, where YouTube Music used to go first.

### Fixed

- **Rename and Retag show every file that needs a change.** The preview of an artist looked at its newest 500 files and only then left out the ones that were fine, so an artist with thousands of files could seem in order. For tags in the library it stopped at 200.
- **Retag leaves files alone that are already right.** A file with a composer, work, remixer or other credit always counted as needing new tags. The preview said the credit would be removed, and every retag wrote the whole file again. The preview for the whole library counted every file; it and the preview of an artist now leave out what the app has written itself and nobody has changed since, so they no longer open those files.
- **Curation of the whole library no longer fails because of a running download.** An artist with a download in progress is curated on its own as soon as that download is done.
- **A library folder chosen in Settings is used for downloads.** Only the folders from `MUSIC_PATH`, `SPATIAL_PATH` and `VIDEO_PATH` counted; without those, new music still went to the standard folder. A change now works at once, without a restart.
- **Music videos next to their song.** A video whose song was not on disk yet went into an album folder of its own under a made-up name. It now waits in the video library until the song is there. When you go back to a separate video library, the `.nfo` file goes along with the video; it stayed behind in the music folder.
- **Music videos of a new artist from TIDAL and Apple Music.** Only the list of YouTube was fetched, because that list counted as a check of all services.
- **A single track whose download is already planned** is no longer looked up again at the service first. For YouTube Music that lookup always failed with "Track missing artist or album info".
- **All writers, players and producers of a song.** With your own MusicBrainz copy only one person per kind of credit was kept: "Back to Black" had Mark Ronson as its writer and not Amy Winehouse. The next refresh of an artist brings in the others; a retag then writes them to your files.
- **YouTube videos above 1080p.** They came in at 1080p with 128 kbps audio, whatever "Highest quality" said. Now up to 2160p, with audio at 256 kbps when your account has Premium.
- **Covers load without holding up the app.** Looking for a cover on a busy hard disk takes a tenth of a second, and the whole app waited for each one. On a real server a page of 48 covers took 6 to 9 seconds in which nothing else was answered. Covers are now read side by side in the background, in 1 to 2 seconds. A cover your browser has seen before appears at once.
- **Importing music videos.** Every downloaded music video was put in the library and then counted as failed, without tags.
- **A video asked for while music videos are off.** The app downloaded it completely and then threw it away without a word. It now says at once that music videos have to be turned on first.
- **Adding a video by hand.** For YouTube it failed with "Request contains an invalid argument", because the artist got lost. For every service the video was then stored without its artist, so importing the download failed; and when the artist's number at the service was also a number in your own database, the video went to that other artist.
- **YouTube Music in the best quality your account has.** With a Premium account music now comes in at 256 kbps (Opus) instead of 128 kbps, in about half the time. The old way also failed on some songs with "Did not get any data blocks", and one such song failed the whole album.
- **System status and the download queue read far less from disk.** Status went through every artist a streaming service ever mentioned, and the first page of the queue through the whole queue. On a busy hard disk that took up to a minute. In a test with a copy of a large library: status from 8.7 to 0.01 seconds, the queue from 2.9 to 0.2.
- **The queue and status keep answering while Discogenius looks up what "Remove unmonitored files" would remove.** On a large library on a hard disk that takes minutes, and in 2.36.0 the queue could wait up to 40 seconds for it.

## [2.36.0] - 2026-12-24

2.34.0 and 2.35.0 were not published; this version contains them. Their rules for "the same song" took some different recordings for one, so do not run them with "Remove unmonitored files" on.

### Added

- **Playlists.** The playlists, mixes and favorite tracks of your services have a page of their own. Each one shows which tracks you have, which are wanted and which are missing; a missing track is one click to download, and an unknown artist one click to add. Follow a playlist to have it read again every day. The tracks you have go into an `.m3u8` file in the folder `Playlists` of your stereo library, which Jellyfin and most players pick up. Following a playlist downloads nothing by itself.

### Fixed

- **Playlist files in a library folder** (`.m3u8` and the like) are no longer offered for removal as leftovers when Discogenius cleans up.
- **What counts as the same song.** Checked against sixteen whole discographies, from Bastille to Miles Davis. Two concerts, a take, a vocals-only track, a 2017 remix next to the original and remixes by different people are now different recordings; before, only one of them was kept. A remaster and "original stereo studio mix" are the song itself and are kept once.
- **Which remaster.** When a service has an album in two masters of the same quality, Discogenius takes the one that was not flattened to sound louder, judged by the loudness figures of TIDAL. "Songs in the Key of Life" is an example. An album is also filled with the release that belongs to the chosen edition, instead of any release with the same songs. Music you already have stays as it is.
- **Mono and stereo** are two versions of a song when MusicBrainz knows both.
- **Removing files is stricter than choosing albums.** When the catalogue leaves a doubt, the file stays. Switching on "Remove unmonitored files" now also keeps removed files for 30 days in the folder `.discogenius-recycle`, unless you had chosen a number of days already.
- **A large library on a hard disk is usable again.** Refreshing an artist asked the database to read every album a service offers, an album page read every music video, the Wanted list read the whole download queue fifty times, and looking for missing downloads read every plan once per artist. Each now starts at the artist or album it is about. On a copy of a library with 1,100 artists an album page went from 1.3 s to 0.02 s and finding the missing albums of an artist from 15 s to 0.1 s, both from memory; from a hard disk the difference is larger.
- **Sorting by popularity.** Nearly every artist and album had popularity 0, so the first page of the library was in a random order: Adele below The Canton Spirituals. Popularity is now the number of people who play an artist or album on ListenBrainz, updated every day. For this ListenBrainz receives the MusicBrainz ids of the artists you follow and their albums. Switch it off under Settings > Metadata Source.
- **A service that is not signed in** holds its downloads until you sign in again. For TIDAL and Apple Music every waiting album used to fail, one after the other; those are retried after you sign in.
- **Fresh releases on Discover** start with the best-known artists. ListenBrainz has no listen counts for albums this new, so the list was in order of date and alphabet.
- **Unmapped files on a phone** fit the screen; the table no longer scrolls sideways.
- The preview of "Remove unmonitored files" no longer holds up the rest of the app.

### Removed

- **Spotify and Amazon Music** are no longer listed as "Soon". Neither could be connected: Spotify asks every user for a developer account, and the only way to Amazon depended on a site that is gone.

## [2.35.0] - 2026-12-23

2.34.0 was not published on its own; this version contains it. A database of 2.30.x to 2.33.0 opens as it is. Make a backup first, and read the note about "Remove unmonitored files" under 2.34.0.

### Added

- **Music you add yourself.** Put a folder with music in a library folder, also with untidy names, and scan. Discogenius recognises artist and album, also of releases no streaming service has, and files it with the right names, tags, cover and lyrics. Covers and texts in the folder come along; the empty folder goes. What it is not sure of waits under Unmapped files. On the first scan after the update, folders that were already there are looked at again.
- **One album or one track, without following the artist.** Search for "bastille bad blood" and the album is on top. Download, in search or on the album page, looks it up on your services and gets it, and nothing else of that artist. The same goes for one track.
- **All videos of an artist.** Discogenius reads the whole list of the artist's YouTube channel instead of the first ten or so.
- **Lyrics from LRCLIB.** When a streaming service has no synchronized lyrics, Discogenius asks LRCLIB, the open lyrics database. It does the same once for the music you already have, in the background. `DISCOGENIUS_LRCLIB_URL` points to another server; empty turns it off.
- **Compare with Plex or Jellyfin.** Settings > Media servers shows which albums the media server has split up, or takes for another album. "Repair" then tells the server which release each album is. Two editions you keep on purpose stay two albums. Nothing runs by itself.
- **Choose a colour.** Settings > Appearance has five accent colours, next to System, Light and Dark, and a switch for colours from the artwork.
- **Skip shorter single versions.** An option in Settings > Filters, off by default. A radio edit that is only on a single is then no reason to keep that single.

### Changed

- **A calmer look.** Pages have a neutral background, dark grey or nearly white, with orange as the accent. Artist, album and video pages, and the player, take their colours from the artwork. The top bar, the side bar and the player bar are one surface.
- **Pages use the whole window.** Covers have one size everywhere: six in a row on Full HD, more on a wider screen, and they always fill the row. The artist page shows the round portrait again, beside the name.
- **NFO files** name every artist, album and video by its MusicBrainz ID, for Kodi, Jellyfin and Plex, with release dates, genres and album types. The NFO file of a video comes from the catalogue instead of the streaming service.
- **Music videos** of an artist are found with one request to MusicBrainz instead of up to seventy, and keep their release date.
- MP3 files are always tagged as ID3v2.4, the only version that has room for every tag.

### Fixed

- **An album you choose is always fetched.** For an artist you follow, monitoring an album that curation had left out did nothing, because of its release type or because its songs are on another album. It now gets an edition and is downloaded. Albums you monitored by hand earlier and never got come in with the next curation.
- Files of an artist who is not in the library were tagged with the artist's MusicBrainz ID as the name. New downloads are right; retag the albums that already have it (More > Retag).
- A single track is filed in the album you asked it for, not in another edition with the same song.
- A download no longer falls back to a service you are not signed in to.
- The Videos page did not load when one video had only a year as its date.
- A music video that MusicBrainz and YouTube time a few seconds apart was listed twice. A studio clip could also end up under a live recording.
- The album page shows the chosen edition as soon as curation has picked it.
- Turning on music videos or Dolby Atmos looks them up for every artist at once. Before, the pages stayed empty until the next monthly refresh.
- MP3 files with an ID3v2.3 tag could not be tagged at all.
- A cover download that was broken off could stop a background process.
- An artist with thousands of albums, or an image host that is down, no longer holds up refreshing the other artists.
- A short outage of MusicBrainz no longer stops the refresh of an artist when the video library is on, and no longer holds an import for review.
- "Follow newly found artists" does what it says. It did nothing before.

### Removed

- `POST /api/v1/media-servers/reconcile`. It could merge two editions into one album in Plex. `/api/v1/config/media-servers/:server/comparison` replaces it.

## [2.34.0] - 2026-12-23

A database of 2.30.x to 2.33.0 opens as it is. Make a backup first, as with every update.

**Is "Remove unmonitored files" on? Turn it off before you update.** The app now recognises more editions as the same album, and curation deletes or moves the files that are on disk twice, also in the scheduled run soon after the update. Curate first, then turn the switch on again: it shows what would go before anything happens. With "Days to keep deleted files" at 0, deleted files are gone at once.

### Added

- **The artist page opens with the artist's photo.** It fills the top of the page and dissolves into the background, which takes its colours from it.
- **Preview of "Remove unmonitored files".** Turning it on first shows how many files would go, how large they are and of which albums.
- **Albums with other artists.** Settings > Filters now asks what comes along with an artist you follow: only their own albums, also albums they share, or also albums by others they appear on. It shows how many albums each choice means.
- **A folder per library for Plex and Jellyfin.** Stereo, Dolby Atmos and music videos can be in one library of the media server or in separate ones; the settings show in which library each folder is.
- One track can come from another edition's better copy: with "Remove unmonitored files" on, a file moves to the edition that is kept instead of being downloaded again.

### Changed

- **Settings has one page per subject**, with a list of subjects on a phone. An old link such as `/settings#audio` opens the first page.
- **System status says what needs you, in plain words**, with a button to the place to solve it.
- **Every page has the coloured background**, the theme follows the system at once, and dark surfaces are lighter than what they lie on, never darker.
- A service that needs a new login is a button in the app bar instead of a bar on every page.
- The album page names the edition that is kept, and shows columns only when they contain something.
- Missing leaves out what is already in the queue; a filter shows it again.
- The app says "service" everywhere, where it said provider, offer or match.
- A task has the same name on the Tasks page, in the queue and in the history.
- Plex and Jellyfin hear about every change of a file, also deletions and moves, once per folder after 30 seconds.
- Only the download plan that runs is stored. The alternatives are computed when you look at them.

### Fixed

- **One album, two or three times** (#357). Editions of the same album that differ a few seconds per track, such as *Making Movies*, are recognised as one. An exact copy is always matched before a near one.
- A stereo library no longer asks for 5.1 and Dolby Atmos editions.
- Replaced editions are cleaned up right after curation instead of the next day (#357).
- The library clean-up works after a normal scan, and says exactly what is missing when it cannot (#357). Empty files and folders that only hold pictures go along.
- Artists and albums nobody follows open without an error, and at once the second time (#357).
- Reads of 95 to 107 seconds while looking for another source of one track (#357).
- Covers of albums that are not monitored are fetched when they are first shown (#357, #358).
- **Artists with thousands of albums** open in a third of the time and send 0.4 MB instead of 9 MB. The app itself loads 176 KB of JavaScript instead of 577 KB.
- Before the first login to a service, followed artists had nothing monitored. Now everything that fits your filters is, and Queue and Missing say that a service has to be connected.
- Small covers no longer have jagged edges.

### Removed

- `GET /artist/lookup`, and the checks `statistics` and `catalog` in `GET /api/v1/system/status`.
- `music_library_id`, `path_from` and `path_to` of Plex and Jellyfin in the settings. An existing pair is taken over.

## [2.33.0] - 2026-12-23

A database of 2.30.x, 2.31.0 or 2.32.0 opens as it is. The first start after the update builds a few indexes; on a large database on a hard disk that takes several minutes. Later starts are fast. Make a backup first, as with every update.

### Added

- **Backups page.** System > Backups lists the backups, makes one, deletes them and restores one. A restore happens at the next restart, and the database it replaces is kept as a backup. When Discogenius no longer starts, put `{"name":"<backup file>"}` in `Backups/restore.json`.
- **Lyrics and Up next in the player.** Synchronized lyrics follow the song and you can click a line to go there. Up next shows the rest of the list.
- **Plex and Jellyfin.** Settings > Media Servers lets them scan an album folder right after an import, rename or retag. It translates folder names when the media server knows them under another path, and tests the connection and the folders.
- **Push messages.** Settings > Notifications sends a message through ntfy, Gotify or Apprise when a streaming service needs a new login, and once a week what was added.
- **Albums by "Various Artists".** A compilation you choose is matched and downloaded, without the rest of the catalogue of Various Artists.

### Changed

- **A much smaller database.** Compact Database (weekly, or start it under System > Tasks) also removes the catalogue of artists nobody follows. A test database of 10 GB became 1.1 GB. Everything of followed artists, and all that a file, choice or download refers to, stays. The first time takes long on a hard disk, and changes wait while it runs. It needs free space for the new, smaller database twice.
- Tasks say why they wait and how far a running one is.
- The queue has one menu per row for moving an album, next to dragging, instead of four buttons.
- Missing leaves out albums that are not out yet.
- "Back to automatic" on an album works in the background and keeps an album you chose of an artist you do not follow.

### Fixed

- **Slow start** (#299). The server answers before the heavy upkeep, and upkeep that finished is not repeated at every start. Containers that wait for a healthy Discogenius start by themselves again.
- **Slow pages** (#299). Statistics, queue, history, Missing and Status find their rows through an index and are read outside the thread that answers requests. Short reads also let the write-ahead log be emptied.
- **Long write locks** (#299). Refreshing credits, curation and housekeeping compare first and write only what changed.
- Completed downloads no longer wait for a database backup, are tried again every minute, and Status says what they wait for (#299).
- The page to connect a streaming service was empty on a phone, and in pieces on a wide screen, while another service asked to reconnect.
- The page of an artist with thousands of albums opens and scrolls without freezing.
- Discover handles an answer of ListenBrainz that is not data.
- Unlocking several albums at once is no longer undone at the next restart.

### Removed

- About 3,900 lines of code nothing used.
- `quality.file_pass_temp_dir`, `metadata.mark_explicit` and `metadata.upc_target` in `config.toml`. Nothing read them; a file that still has them loads as before.
- `GET /mediaFile`, and `startup` in `GET /api/health`.

## [2.32.0] - 2026-12-22

A database of 2.30.x or 2.31.0 opens as it is; the first start rebuilds the track index once and takes longer. Make a backup first, as with every update.

### Added

- **One album without following the artist.** Monitor an album of an artist you do not follow, on the album page, in search or on Discover, and only that album is downloaded. The artist menu now has three choices: all eligible releases, only new releases, only albums I choose.
- **Recycle bin.** Settings > Monitoring > Days to keep deleted files. Deleted and replaced files then stay in a hidden folder in the same library for that many days. The default is 0: delete at once, as before.
- **YouTube PO tokens** (#321). The image contains the yt-dlp plugin that makes them, to get fewer bot checks and refusals. Every yt-dlp run uses its own copy of the cookies.

### Changed

- "Pause" for an artist is now called "Only albums I choose". It does what it says: nothing else of the artist is added, unmonitored or deleted.
- Unmonitoring several albums at once now also deletes their files when "Remove unmonitored files" is on. The button on the album itself already did.
- The artwork background has more depth in dark mode and keeps the colours of the cover apart.
- An album or video without artwork shows the same icon on every page.
- The full database check runs on the weekly backup instead of the live database.

### Fixed

- **Long database locks and a frozen interface** (#299). Track, album and queue lists no longer read the whole catalogue, curation works out its choices before it takes the write lock, and the database check no longer keeps the write-ahead log from being emptied.
- A download that was interrupted while tags were written is imported after a restart (#299).
- The album page shows its editions again when the video library is on.
- A library scan leaves downloads in progress alone. Before, it could list them as unmapped files or fail.
- Status no longer says that downloads are running when they are switched off with `DISCOGENIUS_DISABLE_DOWNLOADS`.

## [2.31.0] - 2026-12-22

The database of 2.30.x opens as it is. Make a backup first, as with every update.

### Added

- **Player bar.** Music plays on when you go to another page, with the album as its queue, previous and next, and media keys. Seeking now also works in Atmos files, and ALAC plays in browsers that cannot decode it.
- **Missing.** Every monitored album that is not complete, with the reason: downloading, in the queue, failed, available or not available. Download one, or all of them.
- **Discover.** New and coming albums of the artists you follow, and what is popular on ListenBrainz. Nothing is added unless you choose it. An album from ListenBrainz opens its page; follow the artist to have it downloaded. Switch the ListenBrainz part off under Settings > Metadata Source.
- **History > Files.** What happened to the files in your library: added, renamed, replaced or deleted.
- **Stray files** (#140). Settings > Monitoring can find leftover files that belong to nothing, show them first and remove them. Music and video files are never removed this way. Automatic cleanup after a full scan is off by default.
- Atmos files found in the stereo library move to the spatial library when their stereo version is there too.

### Changed

- **Navigation.** The Dashboard and its tabs are gone. Artists, Albums, Tracks, Videos, Queue, History, Tasks and Status each have their own page and address. `/dashboard` goes to the queue.
- Artist, album and video pages share one header and one row of actions. "Strip tags" and "Delete files" can be reached on a wide screen again.
- **Downloads.** TIDAL runs two downloads at once, so a box set no longer blocks the rest. Twelve finished downloads may wait for import instead of four, and an import goes before background retags. The TIDAL check before a large album reads its track list at once.
- One filter menu for the library, artist pages and History. Screen readers now hear which filter is chosen, and the album list on an artist page also follows the library type filter.
- "Download missing" moved from the library menus to the Missing page.

### Fixed

- **Long database locks** (#299). SQLite checkpoints ran inside ordinary writes, and several tasks held the write lock while they were reading. Deleting an artist or album no longer holds it while files are removed.
- **Deezer.** Albums were stopped five minutes after they started, also while they were downloading. Replacement tracks named by Deezer are downloaded, and refusals are explained.
- **YouTube.** A request to confirm that you are not a bot pauses YouTube downloads until you sign in again, instead of failing one after another.
- Two editions that download the same track are no longer both monitored (#302).
- Unknown files: `1-01 - Song` is read as disc 1 track 1, every edition of an album is compared, and compilations are recognised better (#294).
- Tags and NFO files: Kodi reads `artist.nfo`, M4A files are no longer marked clean without evidence, and lossless conversion keeps the credits (#294).
- Artwork: a cover that stalls, is empty or is an error page is refused instead of stored (#294).
- A transcode that hangs is stopped, and a crashed Deezer download no longer counts as finished (#294).
- With several local copies of a track, the player takes one your browser can play.

### Removed

- The album list copy in the database (`AlbumLibraryIndex`), which nothing read.
- `GET /api/v1/history`, replaced by `/api/v1/history/files`.

## [2.30.8] - 2026-12-21

### Changed
- fix: resolve v2.30.7 live status, undo deadlock, lock inversion, MBID folder, restart cap, and mutex hold issues (#297) (#298)
- fix: P1 batch from backend functional review (#290) (#293) (#296)
- docs: exploratory backend/functional review vs all .ref_* clones (#290) (#295)
## [2.30.7] - 2026-12-21

### Changed
- fix: P2/P3 batch from UI pass: paths, offline, list perf, a11y, polish (#288) (#292)
- fix: P1 batch from UI pass: monitor-state, naming validation, false-empty states, CI hold budget (#287) (#291)
- docs(agents): standing principles for every agent run (#289)
- docs: exploratory UI pass findings (#277) (#286)
- fix: search/library loading (#268), 404 not-found state (#266), tiddl badge (#265) (#276)
- test(sqlite): default test-mode hold budget multiplier 2 to stop CI flakes (#274) (#275)
- S5: neutral base, artwork-only UltraBlur crossfade, spec material system (graded translucency, Acrylic chrome) (#262) (#270)
- fix(sqlite): M2 follow-ups for admission convergence, dead path removal & write-gate guards (#271) (#273)
- feat(api): add metadata-only live provider smoke suite (test:live) (#256) (#267)
- fix(ui): CoverThumb retries when src changes (bugbot on #264) (#269)
- feat(sqlite): enforce 250ms writer-gate hold budget, sync-typed gate, bounded batcher & chunked admission (#252) (#261)
- fix(ui): queue/history covers fall back to placeholder instead of broken image (#264)
- perf(schema): uncorrelated lock pass at startup (22.9s -> 8ms on 168k fixture) (#263)
- docs(roadmap): exploratory pass 1 findings, live-smoke hold
- docs(design): modal dialogs use solid ContentDialog fill + smoke, not glass
- docs(design): materials and layering spec (graded translucency, UltraBlur base, acrylic chrome)
- docs(roadmap): S2 merged
- feat(app): UltraBlur layer foundations and adaptive NavigationView shell (U1+U2) (#259)
- docs(roadmap): sprint status 16 Dec
- docs(design-review): product vision and target architecture (#218) (#219)
- perf(api): fast UI reads under 300ms p95 and remove read worker shims (#254) (#260)
- feat(import): write each album once via same-filesystem staging (#253) (#257)
- fix(download): end the watchdog -> terminate -> relay-kick loop (#251) (#258)
- docs(roadmap): backend-first ordering and agent routing
- docs(roadmap): link sprint issues
- ci(live-smoke): set temp config dir at step level
- docs(roadmap): downtime sprint plan; ci: manual live provider smoke workflow
- ci(agents): only the repo owner can start agents from issue/PR events (prompt-injection hardening)
- ci(release): allow manual re-run of Docker release via workflow_dispatch (run on a v* tag)
- docs: mark #242, #243 and #244 merged in HANDOFF
## [2.30.6] - 2026-12-07

### Fixed

- A stranded import handoff no longer loops forever. Claiming or re-adopting an old import now refreshes `last_progress_at`, so the watchdog does not kill a freshly claimed handoff on the next tick.
- Recovery repark of an interrupted import is capped at 3 attempts (`DISCOGENIUS_IMPORT_REPARK_MAX_ATTEMPTS`). After the cap the import fails cleanly as `importFailed` with a visible reason, so it can be retried.
- If a successful import claim does not dispatch, the reservation is released immediately instead of leaving the row in `importing` with nobody running it.
- Cancelling a stranded import during recovery no longer silently succeeds. With no download worker it cancels in SQLite; while the old worker is still terminating it returns 503. `DELETE /api/v1/queue/:id` keeps the wait row when cancel did not finish, and `DELETE /api/v1/command/:id` routes download and import commands through the download processor.
- File-pass maintenance (ConvertLossless, ReplayGain, lyrics) waits at most 30 s for a pending import, and dead import leases no longer block backup or compact.
- The lossless and unchecked-FLAC count queries use their partial indexes.

## [2.30.5] - 2026-12-07

### Removed

- Dead modules with no production callers: artist coverage optimiser (test-only), the old playback segment worker (playback uses the segmented cache), scan-policy helpers, and unused response helpers.
- Unreachable curation paths: the empty `lockedEditionIds` set and `locked_selection` branches, plus unused `replaceAutomaticCuration` options (`reasonByReleaseGroupId`, `releasableFileEditionIds`). Curation behaviour is unchanged.
- Unused utility exports (`ConcurrentFetcher`, `getRequiredBoolean`, `spatialAudioQualitySql`).

### Fixed

- Docs that contradicted the code: SQLite `busy_timeout` is 0 on the main thread; write helpers are `withSqliteWriteGate` / `withDbWrite`; UltraBlur bakes a PNG and is wired through `useUltraBlurHero`; Amazon Music and Spotify are listed in the provider contract.

## [2.30.4] - 2026-12-07

### Fixed

- The track list (`GET /api/v1/track`) is much cheaper on large libraries: the unmonitored branch starts from albums so the library checks run once per album instead of once per catalog track, the file branch starts from the library albums instead of scanning TrackFiles, and the unfiltered total counts the candidate set directly (1.28M tracks: page 1.9 s to 0.8 s, total 2.0 s to 0.35 s on a synthetic database).
- The matcher replay priority list no longer builds an automatic index and joins every track with every track match; it uses the existing index (172k files: 50 s to 0.09 s).
- The unmatched artists list on System Status uses a new `ProviderItems(entity_type, title)` index instead of scanning all provider items.
- Batched low-priority writes (artwork, lyric sidecar rows) commit at most 100 writes per writer grant, so a backlog can no longer hold the writer for minutes.
- The lossless storage pass (ConvertLossless and the FLAC level-8 recompress) hands each worker a whole album instead of single files in id order. Workers used to queue on the same album folder lock (and on their own command), which made the pass crawl at about 9 files/hour.

### Removed

- `GET /api/v1/queue/details`: the app never called it (the queue page uses the paginated `GET /api/v1/queue`).

## [2.30.3] - 2026-12-06

### Fixed

- The app no longer freezes for about 11 s per health check. The "failed in the last 24 hours" and "failed imports" health queries re-parsed every completed DownloadAlbum payload (avg 20 KB) for every recent failed DownloadAlbum; `/ping` and the Docker healthcheck timed out and the container went unhealthy. Album keys are now read once per payload and compared as columns (about 0.5 s for both checks on the production database).

## [2.30.2] - 2026-12-06

### Fixed

- Lossless to FLAC conversion carries every source tag instead of a fixed list: MP4 freeform (Picard) atoms, ID3 frames and APEv2 items become their Picard Vorbis names, multi-values (ARTISTS, ALBUMARTISTS, genres) stay multi-valued, and LABEL, BARCODE, ORIGINALDATE, MEDIA, SCRIPT, LANGUAGE, REMIXER, release country/status/type and release track ids are kept. Synced (SYLT) and plain embedded lyrics and all pictures are carried. Verified bit-exact with lyrics byte-identical on real ALAC library files.
- Lyric sidecars follow "Save lyrics" (#229): one shared resolver (sidecar, the file's own embedded lyrics, then provider) prefers synced over plain; every track with lyrics gets an `.lrc` or `.txt` when the setting is on and none when it is off.

### Added

- Resumable, throttled ReconcileLyrics library pass, queued when "Save lyrics" or "Embed lyrics" changes and on the daily maintenance schedule. It uses only the file, its sidecar and lyrics already in the database, never provider lyric endpoints.

## [2.30.1] - 2026-12-06

### Added

- "Always store lossless audio as FLAC" (Settings > Audio quality > Advanced, default on): stereo 16/24-bit ALAC, WAV, AIFF, WavPack and APE become bit-exact FLAC (level 8, decoded MD5 verified, bit depth and sample rate kept) at download import, manual import and in a daily library pass. Tags, embedded lyrics and all pictures are carried over. Lossy files, Atmos (E-AC-3 / TrueHD), multichannel and float/32-bit files are never touched. It replaces `convert_alac_to_flac`; a stored value is migrated.
- Library file passes run on a CPU worker pool (half the threads, at most 4 on rotational disks, under nice/ionice) with SSD scratch space under the config folder; only copy-in and copy-out take the HDD permit, and imports go first.
- Optional "Recompress FLAC to level 8" with measured savings thresholds; ReplayGain measurement runs in the pool without fixed pauses.

### Changed

- The FLAC compression report is measured by trial encoding instead of estimated.

## [2.30.0] - 2026-12-06

### Fixed

- SQLite write congestion: a free writer lock is no longer held back for a queued writer whose thread is busy (after 50 ms any waiter may take it), so imports, heartbeats and the scheduler no longer convoy for minutes. Lease and heartbeat renewals go ahead of ordinary writes, so healthy downloads are no longer requeued by the watchdog.
- Artwork selection/fallback and lyric sidecar index writes are batched under one writer grant; file size and mtime are read before the write lock on every library-file upsert.
- Check Upgrades no longer waits behind completed downloads awaiting disk admission.

### Changed

- `/api/health` and System status share one diagnostics snapshot for 10 s and use existence checks instead of full-table counts.
- 2.30 plan added at `docs/plans/2.30.md`.

## [2.29.1] - 2026-12-05

### Changed

- ALAC to FLAC repacking now encodes at FLAC compression level 8 (was 5), still verified frame by frame and by MD5 before the ALAC is replaced.

## [2.29.0] - 2026-12-05

### Added

- With a YouTube Music Premium login, YouTube-sourced files below 192 kbps are upgraded to the ~256 kbps Premium streams (AAC 141 / Opus 774). The Premium check also runs in the upgrade worker. A manual upgrade pass can be limited to one provider (`POST /api/v1/monitoring/check-upgrades` with `{"provider":"youtube-music"}`); such a pass does not wait for missing downloads first. Opus files without a stored bitrate are measured before deciding.
- YouTube offers show the NORMAL quality tier (label `YOUTUBE_PREMIUM`) instead of LOW once the session is Premium; the label updates on the next refresh.
- Stereo ALAC files are repacked as FLAC at compression level 8 (on by default; Atmos, AAC and multichannel files are left alone). The FLAC replaces the ALAC only after its decoded audio MD5 matches the original. Runs at import and as a daily library pass.
- ReplayGain backfill: albums without ReplayGain are measured with rsgain (idle I/O, one album at a time, resumable) and tagged. A FLAC compression report command samples library FLAC files.

### Changed

- yt-dlp is now >= 2026.11.23 (the pinned 2026.7.4 could no longer resolve YouTube audio formats).
- Lyrics, provider tag supplements and the animated cover are fetched after an import by a separate `EnrichImportedFiles` command, so download and import slots are no longer held for network work.
- Download admission reads one queue page per free provider and merges them in queue order, so a busy provider no longer starves the others.
- A database writer that waits 5 s or more is logged with who held the lock; slow claims and slow slot starts are logged as well.

### Fixed

- A plan-backed download no longer refreshes its own album first, which failed it with AcquisitionPlanInUseError.

## [2.28.4] - 2026-12-04

### Fixed

- A busy database no longer fails scheduled work. Commands that can safely be retried (such as the scheduled download pass) now wait for the database and try again, without using up their retry attempts, instead of being marked as failed after a few busy moments. The queue shows "Waiting for the database to be free".
- Imports now wait for the database before removing unmonitored files that a new download replaces, instead of silently skipping that clean-up when the database is busy. A busy database while retiring set-aside artwork is no longer reported as a problem; the next pass finishes it.
- A download or artist refresh that touches an album while another download or import owns the same plan is now put back in the queue for a minute and retried, instead of ending as failed. A deferred download keeps its place in the download order. Deferrals are logged as a single line instead of a failure with a stack trace.

## [2.28.3] - 2026-12-04

### Added

- The main navigation is now a Lidarr-style sidebar: Library, Wanted, Activity, Discover, Playlists, Settings and System. The old dashboard is no longer the home page; `/dashboard` opens the activity queue.
- Searching for an artist queries the local library and the online catalogue at the same time, so the first results appear without waiting for both sides. Adding or following an artist is confirmed immediately; the rest of the discography is filled in in the background.
- Scan, refresh and download commands now record how long each phase took, and system status shows how long the database write lock was held. This is measurement only, to guide later performance work.

### Changed

- The dashboard "Library maintenance" buttons are gone. They are not moved to another menu. Rename and retag that already exist on library pages are unchanged.
- A dead, unused album release switcher and several unused UI helpers have been removed.
- Agent workflow runs now stop after two hours instead of hanging for up to six, and they no longer fall through to a Cursor cloud agent.

## [2.28.2] - 2026-12-03

### Fixed

- Library retagging no longer scans the whole track and recording catalogues for every file when it looks up artist credits. Those lookups now use the MusicBrainz id index, so a library-wide retag can keep moving at a practical pace.
- A file that already has the right catalogue tags is planned only once during apply, instead of building the same tag list a second time before writing.
- The library retag progress text now includes the file count inside the current artist, so a large artist no longer looks frozen for a long stretch.
- A library scan no longer takes a database write lock for every already-known file just to drop a stale unmapped-file row. Those clears happen in batches of 200.

## [2.28.1] - 2026-11-30

### Fixed

- A library scan no longer re-points already-imported files onto a different album edition. Rename now plans paths from the file's current linkage (the edition already in its folder), so a track such as Walk of Life stays on its 1987 edition instead of being moved and renumbered onto a 1985 sibling. Files that were already rebound this way are restored from the folder MBID before a library rename starts.
- Asking for a retag status of a whole artist no longer freezes the app for minutes. Use the background library retag preview instead.
- Unmapped-file records that only duplicate a path already linked to a track or extra are removed from the list without deleting the real file, and a later scan does not add them again.
- Leftover lyric and artwork sidecars that cannot be linked to an owner (orphaned `.lrc` files, leftover artist `backdrop.jpg`/`logo.png`) can be cleaned after a library inventory, instead of being blocked with "Settle applicable sidecar ownership before cleanup" (#170).

### Changed

- The contributor guide now says to remove or rewrite a faulty path before adding new code.

## [2.28.0] - 2026-11-30

### Added

- You can preview and then rename or retag the whole library from the dashboard. The work runs in the background, one artist at a time, so the app stays responsive and downloads keep going. A rename preview of the entire library no longer freezes the app.
- Unmapped files can be previewed and then deleted in one step, including spatial and Atmos files.
- Local track previews start playing as soon as the first part of the file arrives, instead of waiting for the whole file.

### Changed

- Edition selection on the album page sits behind an Edit button, and the manage-editions dialog shows the source choice only when you ask to change it.
- A rename preview now compares the stored file path with the expected path, so already-correct files are not listed as needing a rename.
- Orphan lyric and metadata sidecars found by a library scan can be deleted with the other cleanup candidates.
- Recanonicalizing a recording or track no longer marks the file as needing a rename when its path has not changed.
- An edition whose acquisition plan is in use is left unchanged for that refresh, instead of failing the whole artist.
- Artwork recovery skips a busy database and tries again later, and waits longer for a write lock (#188).
- Apple wrapper restart requests wait at least five minutes between attempts.

## [2.27.6] - 2026-11-28

### Fixed

- Apple downloads are no longer left waiting on a "decryption server is stuck" message from before an upgrade. As soon as the wrapper ports accept connections, that hold is cleared and the albums can download.
- Starting Discogenius no longer restarts the Apple wrapper while it is still coming up, and does not put a working Apple install on hold during those first seconds.

## [2.27.5] - 2026-11-28

### Fixed

- Apple Music downloads no longer restart a wrapper that is already working. A port check that saw IPv6 first was treating a healthy IPv4 wrapper as down, including when the IPv6 attempt simply hung.
- Tracks that still have a working preview are no longer marked permanently unavailable after one failed download. After a few failures, Discogenius checks the preview once and marks the track unavailable only when that check fails. On startup, older unconfirmed marks are cleared so those albums are tried again. A track that is truly unavailable no longer keeps its provider badge.
- Long "Checking track availability" and import steps report progress, so the download worker does not kill them. An import that was interrupted is run again instead of being left failed with files on disk.

## [2.27.4] - 2026-11-24

### Changed
- perf(catalog): stop mirroring unmonitored catalogs, scope TrackSearch & plans, add bounded pruning (#179) (#186)
- fix(mediafiles,health): fix Unicode case-fold prune guard, album supersede keys, and root repair containment (#184) (#185)
## [2.27.3] - 2026-11-23

### Changed
- fix(download): stop replanning repeated deterministic offer failures (#173) (#174)
- fix(tidal): hold download on token refresh window instead of fallback (#156) (#164)
- fix(refresh): skip disabled libraries, order own catalog before collaborations, add catalog/tracklist TTLs and rate-limit retry (#152) (#160)
- fix: system health (#171), library/queue/FTS5 startup (#172), ZFS safety, and frontend/SSE audit fixes (#176)

## [2.27.2] - 2026-11-23

### Fixed

- The app no longer freezes for up to a minute during refreshes. Background statistics and video-link updates held the database write lock far too long, so other work (curation, downloads, the UI) had to wait or hit "database is locked" errors. Album review writes now also wait their turn instead of failing (#178).
- Artist statistics such as album counts can no longer be saved stale when another change lands during a refresh (#182).

## [2.27.1] - 2026-11-23

### Fixed

- Missing music downloads again for almost every monitored album. A duplicate-match check flagged each track as conflicting with itself, so most missing albums were silently skipped and only a few dozen were queued per pass (#177).

## [2.27.0] - 2026-11-22

### Fixed

- An upgrade that renamed a file only by upper/lower case deleted the new file on case-insensitive disks (such as many ZFS/SMB datasets), leaving a library entry without a file. Lyrics and thumbnails had the same problem. A library scan now drops such entries so the missing tracks download again.
- Retrying a failed download from the queue history works again; a retry that cannot run now says why.
- Curation no longer holds the database for up to a minute per large artist, which made other actions fail with "database is locked" and slowed the whole app.
- Deleting files, monitoring or unmonitoring artists, reordering or disconnecting providers, matching unmatched artists and cancelling tasks no longer fail with "database is locked" while curation or a refresh is running. Deleting files can no longer leave library entries for files that are gone.
- Changing the provider order now always rebuilds download plans; before, it could save the order without replanning.
- Upgrade checks wait until a running curation or missing-music pass has queued its albums (#167).
- Deezer albums that Deezer no longer delivers, and YouTube videos that were removed, are marked unavailable and replanned instead of failing every pass (#159).
- A refresh stuck on a rate-limited provider now says which provider and step it is waiting on.
- An upgrade that renames a track removes the old track's own lyrics file.
- A failed fallback download names the provider that actually failed.

### Changed

- Failed downloads and tasks show the cause and what to do next instead of raw tool output; the original error is one click away under Details.
- Navigation has text labels and a System entry; paused downloads show an explanation; the System status page lists problems first; an empty library offers "Add an artist".

## [2.26.11] - 2026-11-21

### Fixed

- Missing music keeps downloading before waiting upgrades even when hundreds of missing albums are queued at once; previously a long run of new missing albums could slip in behind the upgrades (#168).

## [2.26.10] - 2026-11-21

### Fixed

- A manual "check for upgrades" now waits while missing music is still queued, just like the scheduled check, and queues at most 100 albums per run instead of the whole library. Repeated runs continue where the previous one stopped (#165).

## [2.26.9] - 2026-11-21

### Fixed

- Missing music now downloads before waiting upgrades: a newly found missing album is queued ahead of the first waiting upgrade instead of behind all of them (#161).
- Starting a library scan for one artist no longer fails with "database is locked" while a curation or refresh pass is running; the request waits for its turn to write (#162).

## [2.26.8] - 2026-11-21

### Fixed

- An Apple hi-res ALAC file that was stored as 16-bit / 1 Hz is now fully corrected on the next library scan: its imported and source quality, and the Apple track's delivered quality, are set to hi-res too, so planning no longer treats Apple as lossless-only for that track. A file whose sample rate cannot be re-measured no longer gets re-read on every scan (#158).

## [2.26.7] - 2026-11-21

### Fixed

- Catalog refresh no longer leaves editions unchanged when MusicBrainz merges two recordings that already share a recording relation, a provider video match or a library video selection. The duplicate row is dropped and the rest moves to the surviving recording, so the edition update commits and the release group is stamped complete (#151).

## [2.26.6] - 2026-11-21

### Fixed

- Apple Music: the decryption wrapper no longer deadlocks after a few days of uptime. The wrapper keeps thread ids in 16 bits, so it hung once its container's PID namespace passed 65535, which looked like a crash loop or an expired session. The supervisor no longer forks while idle, and it exits before the namespace gets close to that limit so Docker restarts the container with a fresh namespace. The session is kept (entrypoint v12, #153).
- Apple Music hi-res ALAC files are now measured with ffprobe instead of being stored as 16-bit / 1 Hz. The misread made every Apple hi-res album look like an upgrade candidate, so the same albums were downloaded again each day. Existing files with an impossible sample rate are re-measured on the next library scan (#155).
- Quality upgrades are planned only from the album's selected acquisition plan. A file from another edition or provider is no longer counted or queued as an upgrade, and a hi-res file is kept when the winning plan only offers lossless (#146).

### Changed

- Scheduled upgrade checks wait until all missing music has been downloaded. Missing downloads always come before upgrades (#146).

## [2.26.5] - 2026-11-18

### Fixed

- Quality upgrades no longer import files into the library and then fail with "imported tracks without exact provider offer identity". Album and track upgrades now carry the exact track offers of the winning acquisition plan, and an upgrade whose offers cannot be resolved is skipped instead of queued. At import time, a payload without offers is rebuilt from the current acquisition plan, and if that is not possible the import stops before any file is moved into the library, so the same albums are no longer re-downloaded every upgrade check (#148).

## [2.26.4] - 2026-11-17

### Fixed

- Apple Music downloads that fail on a truncated or corrupt media segment ("decode mdat ... does not match expected length", "unexpected EOF") are now treated as transient download errors and retried on the same offer, instead of holding Apple Music as an authentication failure. An auth hold now only happens when the decryption wrapper is unreachable, the wrapper reports a Sign-In or CKC session error, or real decrypt errors repeat. A wrapper that is restarting or unreachable shows "decryption wrapper is not answering"; the re-authenticate prompt is shown only for an actual session problem (#144).

## [2.26.3] - 2026-11-17

### Fixed

- Quality upgrades no longer download a track and then fail at import with "Audio import requires an explicit stereo or spatial destination". Every upgrade (track, album and video) now carries the destination library of the file it replaces, so a stereo file is upgraded into the stereo library and an Atmos file into the spatial library. Upgrades whose destination cannot be determined are skipped before downloading, and a single-track import without a destination falls back to the library of the existing file (#134).

## [2.26.2] - 2026-11-17

### Fixed

- Apple Music: a wrapper restart now stops the whole decryption-server process tree and waits for its ports to be free before starting again, then checks that the server actually answers. While Apple is held because the wrapper is not answering, Discogenius keeps re-probing with backoff and re-requests a restart, and the message says the decryption server is stuck instead of asking to re-authenticate (#133).

## [2.26.1] - 2026-11-17

### Fixed

- Existing databases get the `UnmappedFiles.file_mtime_ms` column added by #124. Without it, library scans failed on installs created before that change (#141).

Note: 2.26.0 was tagged but never published. This release contains everything listed under 2.26.0.

## [2.26.0] - 2026-11-17

### Fixed

- Lyrics can no longer stall an album. TIDAL lyrics requests get one 10-second attempt. Each track's lyrics lookup is capped at 20 seconds and a whole album at 5 minutes. A slow lyrics service now means a warning and missing lyrics, never a stuck or failed download. Lyrics tiddl already delivered are kept (#135).
- The download watchdog no longer stops jobs that are waiting on the database write gate or on a provider rate limit (#107).
- Apple Music: when the decryption wrapper does not answer, Apple downloads are held instead of burning retries, and they resume when the wrapper answers again (#112).
- Case-insensitive library roots: a rescan no longer lists linked track files as unmapped (#111).
- Restored the main-thread SQLite busy timeout, an organizer fallback, and the edition id on renames (#118).
- An empty provider string no longer breaks the rate-limit backoff check (#132).

### Added

- Partial album imports with per-track results, and a guard so a stereo want is never filled by an Atmos offer (#76).
- AcoustID recording check for manual and unmapped imports (#116).
- Track files record which provider they came from (#72).
- Plex and Jellyfin integration with MBID reconciliation (#78).
- Servarr-style locale alias lookup and explicit original or localized artist naming tokens (#79).
- Read-only derivative-sources report endpoint for retagging (#75).
- Album page: an editions summary bar and a Manage editions dialog (#119).

### Changed

- Faster queue: keyset pagination, filters, an off-thread read worker, and an album hydration timeout (#77).
- Library scans skip unchanged unmapped files and re-check them after catalogue updates (#113).

### Held back

- Automatic stray-file deletion, stereo/Atmos placement enforcement and the disk-vs-database reconciliation (#129, #130) were reverted for this release. They can delete or overwrite linked tracks in some cases, and they come back after the safety fixes.

## [2.25.6] - 2026-11-12

### Fixed

- A TIDAL timeout on one track no longer fails the whole album. Timed-out TIDAL requests are retried, and if a track still fails after retries while the rest of the album downloaded, the album completes with a warning that lists the failed tracks. Non-transient errors (auth, downloader down) still fail the album clearly.

## [2.25.5] - 2026-11-11

### Fixed

- SQLite no longer holds the write lock for minutes during credit sync. Unchanged credits skip the write lock, MBID lookups use the index, and relationship refreshes release the lock between batches so imports and heartbeats can proceed. This cuts the multi-minute "database is locked" stalls that slowed the API after v2.25.0.

## [2.25.4] - 2026-11-11

### Fixed

- Albums that already have most tracks in the library no longer fail as "All tracks unavailable" when the only remaining tracks are unavailable at the provider (for example Herman Brood – My Way: The Hits). They now complete with a warning that lists the unavailable tracks. Albums with nothing in the library and only unavailable tracks still fail clearly.

## [2.25.3] - 2026-11-11

### Fixed

- Albums that finish with a warning (for example Apple Music albums with unavailable tracks, or imports with missing tracks) now store the "completed with warning" outcome, so they show up under the Warnings filter in queue history instead of as plain completed or empty.

## [2.25.2] - 2026-11-11

### Fixed

- Apple Music albums downloaded track by track (compilations, retrospectives, partial or missing-track downloads) no longer fail as a whole when one track returns "Failed to dl aac-lc: Unavailable". Available tracks are downloaded and the album completes with a warning listing the unavailable tracks; only an album where every track is unavailable fails.
- Apple album track IDs now resolve for releases stored as `release` in ProviderItems, so follow-up single-track downloads work after a first-track failure.
- Transient download errors (timeouts, network or disk errors) no longer mark a track as permanently unavailable.

### Changed

- Agent dispatch workflow: non-agent label runs no longer cancel agent runs, and agent errors now fail visibly.

## [2.25.1] - 2026-11-10

### Fixed

- The disk-admission fairness test no longer flakes when a worker is torn down mid-wait. A killed waiter now also drops its I/O and folder-lane waiter counts, so a later command is not left blocked on a reservation that should already be gone.

## [2.25.0] - 2026-11-10

### Fixed

- An Apple Music album no longer fails as a whole when one track is unavailable. The rest of the album is still downloaded, the missing track is recorded as unavailable, and a session or network error still stops the job immediately.

## [2.24.0] - 2026-11-10

### Fixed

- Housekeeping no longer holds the disk-intensive slot, so completed-download imports and new downloads can start while it runs. It yields between steps, reports progress, honours cancel, and stops cleanly after 15 minutes instead of being killed and retried three times. Enabling or disabling a scheduled task waits on the SQLite write gate, so the request no longer fails with "database is locked".

## [2.23.0] - 2026-11-10

### Changed

- Status icons use semantic Fluent colours, and frontend lint now rejects styling that is not Fluent UI.

### Fixed

- Track artist tags follow the MusicBrainz track credit instead of copying the album credit onto every track. A duet or collaboration keeps both artists after a refresh. Featured credits, printed names such as "Diana Ross & The Supremes", and ARTISTSORT stay with that track. Followed-artist folders use the MusicBrainz name rather than the provider spelling.

## [2.22.0] - 2026-11-02

### Added

- Unmapped folders can be imported without clicking each track. Discogenius groups the files by folder, prefers a shared MusicBrainz release id, and otherwise scores album, artist, title, track number, and length the way Lidarr does. David Bowie's 1967 album and Taylor Swift's 1989 deluxe land on the official editions. A dry run (`POST /api/v1/unmapped/auto-import` with `dryRun: true`) reports the planned monitor, rename, retag, and cover actions and does not move or change any file. A folder that is still unclear stays in review with the reason. Linked track files can be sent back to Unmapped for another match without moving them on disk.
- Tags follow Picard's multi-value fields: separate artist, label, catalog number, genre, and credit values, album artist as either the full credit or one primary artist, and MusicBrainz relationship credits (composer, producer, and the other credited roles) on audio and music videos.
- Release type is written as the MusicBrainz primary type plus each secondary type, one value per field, so Plex can file a remix under Remixes. `mixtape/street` stays one type. An old single field such as `album; compilation` no longer matches, so the next retag rewrites it.
- Library curation can be left on automatic. A person's album decision is kept, and every album can be unlocked at once without dropping edition choices or exclusions. Compilations fill gaps unless you ask for the fewest albums.
- Provider sign-in is remembered as ok, needs a new login, or unknown. A dead login holds that provider's queue and a banner offers to connect again. TIDAL refreshes itself instead of locking you out until a manual login, and Apple is probed until its helper answers.
- Rename can preview the whole library, including collisions, paths that are too long, and folders that should share one MusicBrainz id. Duplicate copies of the same track in one library can be resolved, and a manual import replaces the album's existing file for that recording only after the new file is in place.

### Changed

- Artist folders use one display name, reuse an existing MusicBrainz id folder, and keep each path piece within 255 bytes. Artist names can come from MusicBrainz locale aliases. Track artist tags use the MusicBrainz track credit.
- Quality keeps one setting as the source of truth and stores the quality that was actually delivered separately. Album badges show the best track you have, next to the provider's label. Scheduled upgrade checks wait on upgrade downloads rather than the whole queue.
- Retag and rename walk one album at a time and can resume after a restart. FLAC and MP3 tags are rewritten in place when the file has room. MP4 tags are rewritten in place when the atom layout allows it. A bad cover or a tag that fails to read back no longer fails the whole library.
- Downloads and imports keep going when one album is busy, a provider offer is stale, or the process restarts before the first file change. An import does not count as choosing an edition and does not lock the album.

### Fixed

- A file with no known length is not scored as zero seconds. Planning reads the length from the file and falls back to the stored one, and a release that simply has no lengths does not beat a closer title match.
- Artwork recovery no longer stalls the library when one cover intent fails. A failed replacement is retired and a new cover is fetched. Images you placed yourself are kept. Selected covers are published as real library images, and cache originals are removed only after a library copy exists.
- Catalogue refresh keeps recording credits, video links, and acquisition plans when MusicBrainz merges or moves a recording. A provider item that could fill two different tracks matches neither. Karaoke and tribute releases are refused. An upgrade does not delete another album's copy of the same recording.
- Scans resume, keep uncertain files for review, and do not treat an unfinished inventory as complete. Empty-folder cleanup stays inside what the scan actually verified.

## [2.21.0] - 2026-10-06

### Fixed

- Preserve stable catalog track identities through position changes and moves between editions. Connected editions reconcile atomically, incomplete track lists fail explicitly, and unchanged hashes cannot hide missing or surplus children.
- Release unused acquisition candidates when their catalog tracks disappear. Selected plans, queued downloads and active download/import commands protect their references; failed reconciliation rolls back candidate removal.
- Route command and pipeline statistics writes through shared writer admission. Smaller read batches yield between artist groups, indexed artist scopes avoid casting identity columns, and changed inputs are checked before persisting counters.
- Persist per-artist curation failures and fail the command when any artist fails, instead of displaying a successful command with errors.
- Plan video-recording relationships before taking writer admission and validate their inputs before applying changes.
- Admit canonical file-link backfill and preserve a competing rename or track assignment. Repeated scans preserve duplicate ownership and report actual additions and changes.
- Inventory loose media and unknown folders through resumable root scans, and include unambiguously identified plain-name artist siblings. Preserve unknown media and unavailable-root records for review.
- Schedule the next routine root scan from successful whole-library completion, rather than its original queue time. Scoped scans, failures and stale claims do not satisfy that interval.
- Bound embedded artwork to a 1200-pixel JPEG and 2 MiB, while retaining full-resolution originals and library cover sidecars.

### Validation

- Replay of eight captured failed refresh groups reconciled 1,808 incoming tracks and 37 identity/position conflicts, discarded three unused candidates and preserved surviving row identities, file references and decoded test audio. The repeat made zero writes.
- On the local 11 GB, 518-artist clone, warm statistics refreshes with a competing writer preserved identical results and reduced maximum event-loop delay from approximately 412 ms to 55 ms. During 17 refreshes, 850 mixed API requests succeeded with p95 responses of 47-52 ms. These are local warm-cache measurements, not NAS throughput guarantees.
- Native Linux and Windows tests cover held-plan protection, rollback, writer fairness, concurrent identity changes and persisted statistics truth. The test app completed curation for all eight captured artists; real-file scan and rename previews were also inspected.
- Deploy with acquisition paused for live validation. Existing rename/sidecar conflicts, complete-library presentation and strict cleanup remain separate acceptance work.

## [2.20.0] - 2026-10-03

### Fixed

- Commit catalogue completion hashes only after all track chunks and artist credits succeed. Interrupted refreshes retain incomplete state and retry the same payload instead of silently skipping unfinished tracks.
- Verify exact edition and catalogue track identities before skipping a matching hash, so previously interrupted or pruned children are repaired. Catalogue fetch and persistence failures now fail the refresh visibly.
- Ordinary folder scans repair missing sidecars and index existing files without regenerating existing artwork or NFO content. Explicit metadata refresh still updates those files.
- Skip database writer admission for unchanged sidecar records while preserving canonical facts and repairing missing library ownership associations.
- Discover local lyrics directly from physical TrackFiles, including files without provider matches. Ordinary scans no longer perform provider matching or animated-artwork lookups for this repair pass.
- Describe the scan phase as checking sidecar files rather than always backfilling metadata.

### Validation

- Active-schema regressions cover unchanged filesystem contents and timestamps, zero repeated sidecar writes, missing-NFO repair, explicit metadata refresh, provider-free lyrics and ownership-link repair.
- An isolated production container used a real 68-track MusicBrainz release group, interrupted after 50 tracks. Retry restored every track, the next unchanged pass made no writes, and a deleted child was repaired.
- Repeated scans in the local production container reported no file changes for two artists with 29 staged media files. The final warm scan took 204 ms; existing indexed sidecars retained identical contents, timestamps and database rows.
- Publication of the 2.19.4 candidate was cancelled before image publication when the interruption flaw was found during recovery review.
- Full local CI passed. The API run had no failing assertions; the known provider-registry test-runner clone failure passed all three tests on its isolated retry. All 186 frontend tests passed.

## [2.19.3] - 2026-10-03

### Fixed

- Bound canonical catalogue detail queries to 32 release groups. Artist refresh reconciles each batch before fetching the next instead of querying and retaining a prolific artist's entire edition/track catalogue at once.
- Preserve committed catalogue batches when a later bulk fetch fails, and propagate the fetch error to the command.

### Validation

- Reproduced Bruce Springsteen's local MusicBrainz timeout with 2,138 groups. The bounded replay returned all groups and 146,972 track occurrences; its longest query took 615 ms. A 32-group comparison produced identical metadata.
- Full local CI passed with 1,945 API and 186 frontend tests. Active-schema regressions cover persistence before the next fetch and recovery after a later fetch failure.

## [2.19.2] - 2026-10-03

### Fixed

- Keep each physical audio/video path's exact TrackFiles row when several files share a provider resource. Scans no longer retire another edition's file row, and an existing playable path cannot silently change its owning Library.
- Deduplicate track sidecars within the linked physical file, with directory scope for unresolved links, instead of deleting lyrics from other edition folders.
- Preserve stored track/disc positions when a recording has no canonical track occurrence. A known edition count must not become track zero, and tag scrubbing must not erase the unresolved position.
- Avoid introducing an ID3v1 tag when TagLib creates default tags in memory for a file that did not have one on disk.

### Validation

- Active-schema regressions reproduce cross-path row loss, cross-edition lyric deletion and silent library reassignment. Native FLAC, M4A and MP3 retags verify unresolved positions remain intact and the second pass is a no-op.

## [2.19.1] - 2026-10-03

### Fixed

- Attach the exact canonical edition and track before manual-import finalization writes tags. Retain unmapped work until tagging succeeds, so a failed write can be retried without losing the operation or reporting a false success.

### Validation

- Active-schema regression checks canonical binding before a simulated tag failure and a retry using the same file identity. Local testing follows a real TIDAL acquisition through import, native tags and decoded-audio verification.

## [2.19.0] - 2026-10-02

### Changed

- Housekeeping checks stale sidecars outside database writer admission and commits guarded removals in small batches. Directory ownership checks use normalized-path indexes, and sidecar deduplication releases the writer between artists.
- Maintenance dispatch checks every 250 ms by default so checkpointed rename and retag work can make progress without repeated two-second admission gaps.
- Apple Music honors Retry-After, shares provider cooldowns across workers, bounds network requests, and stops collaboration searches when the service throttles requests.

### Fixed

- Keep distinct physical audio files as distinct TrackFiles instead of deleting their rows during housekeeping. Row-only deduplication made scans recreate file IDs and broke durable rename plans and linked sidecars.
- Serialize media mutation across refresh, retag and rename workers with shared file locks. Worker exit releases its reservations only after physical termination. Retag verification uses the metadata snapshot actually written.
- Continue a rename plan after safely refusing a file whose catalogue identity changed. Preserve the individual error without aborting the rest of the library.
- Embed full-dimension JPEG artwork within FLAC's metadata-block limit while retaining the untouched full-resolution original sidecar. Share the prepared embedded image within each bounded retag session.
- Fall back to atomic Mutagen Xiph-comment writes when native FLAC, Ogg or Opus tagging fails.
- Reject empty or malformed rename/retag/strip selections at both the API and command execution boundaries instead of expanding them to the whole library.
- Keep a stored file's edition context when computing rename paths. Curation may choose an acquisition destination, but cannot make rename disagree with the file identity used for tagging.

### Validation

- Active-schema regressions cover competing housekeeping writers, guarded stale-sidecar removal, retained physical-file identities, shared media locks and worker termination, catalogue changes during retag verification, oversized artwork, and provider cooldowns across workers.
- Live media audit: 123 sampled tracks decode successfully. All 98 samples present in the pre-maintenance snapshot have identical decoded audio. This is a sample audit, not verification of every library file.

## [2.18.0] - 2026-09-29

### Changed

- Checkpointed maintenance releases its FIFO queue turn after each completed work unit. Waiting rename, retag and scan commands can alternate without changing their priority or manual-trigger ordering.
- Ordinary disk reconciliation indexes existing lyric sidecars without fetching missing lyrics online while holding disk admission. Imports and explicit artist metadata refreshes retain lyric enrichment.
- Dashboard statistics retain the last valid snapshot during mutation-triggered background recounts. Bursts of file events share one read worker instead of making each request wait for the full catalogue.

### Fixed

- Persist download completion and failure state under writer admission before retiring the attempt. Buffered progress can no longer leave completed imports displaying an old importing phase.

### Validation

- Active-schema regressions cover queue rotation after real checkpoint transitions, matching activity/execution order, statistics invalidation during a 100-event burst, local lyric indexing without provider requests, and terminal writes behind a competing writer.

## [2.17.1] - 2026-09-29

### Fixed

- Wake the dedicated download worker when a maintenance command checkpoints and releases disk admission. Schedule delayed retries at their deadline so recovered downloads do not depend on an unrelated queue event.
- Restore indexed provider identity lookups in video-to-audio repair and scope relation reads to each exact recording batch. Album counterpart ingestion now commits separately from its bounded repair follow-up.
- Await shared writer admission when indexing, relinking and tracking newly discovered library files. Persistence failures stop the scan instead of reporting skipped files as a successful reconciliation.
- Write Mutagen compatibility tags to a private working copy with a child-process timeout, then replace the original only after success. Library and import scanners exclude both tag and FFmpeg working files.

### Validation

- Equivalent production-database replays produced identical recordings, video matches and relations. A 275-video replay fell from 23.5 to 4.3 seconds, with its longest writer hold reduced from 6.5 seconds to 270 ms.
- Real M4A compatibility tagging retained decoded audio. A deliberately failing writer retained the exact original bytes and cleaned its working file. Real WAV discovery and competing-writer scan regressions pass.

## [2.17.0] - 2026-09-29

### Changed

- Rename, retag and tag stripping now keep durable file plans and release the disk queue between bounded work units. Completed downloads waiting for import take precedence over new manual maintenance after one minute.
- Ordinary library scans checkpoint each artist, release the disk queue between artists, and perform missing-file checks outside the database writer lock.
- Artist video refresh and catalogue video relations release database writer admission between small batches instead of holding it for the artist's entire repair pass.
- Planned shutdown drains command work units, and file cancellation waits for the current file to settle before releasing its reservation. Compose allows 90 seconds for shutdown.

### Fixed

- Journal exact file moves and duplicate deletion before filesystem mutation. Startup and watchdog recovery reconcile interrupted operations with committed database rows; unresolved evidence blocks conflicting disk work.
- Limit queue details to the requested page and scope artist album, video and top-track queries before loading related library/provider facts. Cover pending queue counts with an index to avoid reading large payload rows.
- Preserve continuation progress, original start time and retry budget. Import waiting time now uses its readiness timestamp rather than progress heartbeats.
- Reject checkpoint writes from retired workers, including terminal commands. Close streaming HTTP connections during shutdown after worker drain completes.
- Verify file facts after tag stripping and emit rename events only after the database commit.
- Upgrade the pinned SQLite binding to better-sqlite3 12.8.0 with SQLite 3.51.3, including the upstream WAL reset fix.

### Validation

- Full CI, an 11.4 GB production database copy, real M4A retag/rename/cancellation, Linux process-crash recovery on both filesystem paths, and browser/mobile checks. Remaining architecture work and the separate 3.0 acceptance gates are documented in `docs/RUNTIME_FOUNDATION_REVIEW.md`.

## [2.16.24] - 2026-09-28

### Fixed

- Show recovered and retried activity items as queued, with earlier failures labelled as the previous attempt rather than the current error. Queued rename and retag jobs no longer display the old attempt's processed-file count.

## [2.16.23] - 2026-09-28

### Fixed

- Reject Streamrip's legacy Deezer fallback when the requested quality has no media URL. That fallback silently forces 128 kbps MP3 and uses retired CDN hosts; quality failures now explain why acquisition stopped.
- Treat Deezer DNS failures as transient network errors rather than unavailable tracks.

## [2.16.22] - 2026-09-28

### Fixed

- Verify MP4 comments, lyrics, and other text from their raw UTF-8 atoms. Semicolons no longer truncate verification through TagLib's string-list reader and cause valid M4A retags to roll back.
- Allow an authenticated Apple Music wrapper up to two minutes to open its ports after restarting before acquisition fails. Readiness waits remain cancellable and missing downloader tools still fail immediately.

## [2.16.21] - 2026-09-28

### Fixed

- Limit album video-counterpart repairs to the recordings touched by that album, including their accepted offers. Whole-artist repairs no longer repeat for every album and monopolize the SQLite writer while completed downloads wait to import.
- Prepare artist video matching before requesting writer admission.
- Wait for writer admission during housekeeping, including per-artist file pruning, so maintenance cannot collide with rename, retag, or import persistence.

## [2.16.20] - 2026-09-28

### Fixed

- Keep library selection controls visible and move excess actions into the overflow menu in portrait and landscape layouts.
- Avoid walking all library roots after every artist rename, and use exact indexed provider identities when reconciling renamed sidecars.
- Check Apple Music wrapper readiness before track acquisition, allow three seconds for port checks under load, and avoid repeating provider provisioning failures as track retries.
- Preserve queue track progress by exact occurrence when partial events or stale polling snapshots arrive. Import handoffs clear download telemetry once, and older download events cannot replace an active import or reset completed tracks.
- Check TIDAL tracks before acquiring album files, mark removed resources unavailable, and try proven alternatives from the same provider. Acquisition planning excludes unavailable provider tracks even when their audio variants still advertise availability.
- Wait for SQLite writer admission when retrying background tasks or clearing history. Optional history cutoffs retain queued retries and newer failures after an audited snapshot.
- Move cached full-resolution album artwork into the album's cover sidecar after a verified write, leaving only the 250/500 display proxies in MediaCover. The sidecar itself remains the original for retagging and follows its tracked identity through renames. Embedded audio covers retain the full-resolution bytes without the former 1200-pixel cap.
- Reconcile embedded artwork when cover sidecars are disabled, and use the album cover when an edition-specific cover is absent. Switching artwork preference continues to refetch the selected source and reconcile library files without retaining alternate full-resolution archives.

### Changed

- Queue and activity lists use explicit load-more controls on mobile and load additional items on scrolling in the desktop layout.
- Use consistent monochrome checkmark and warning glyphs across activity, queue history, and import status displays.

## [2.16.19] - 2026-09-28

### Fixed

- Wait asynchronously for the SQLite writer when persisting download queue pause and resume, including first-start pause defaults. Queue controls no longer fail with a lock error during concurrent imports, and acknowledge only after the operator's choice is saved.

## [2.16.18] - 2026-09-28

### Fixed

- Read complete Ogg/Opus artwork through TagLib when pictures span multiple container pages. Valid large-cover writes no longer fail verification or roll back, and previews no longer show a truncated image as the current cover.
- Wait asynchronously for the shared SQLite writer before updating changed-file facts and verification timestamps during artist scans. Concurrent imports no longer make this scan phase fail with `SQLITE_BUSY` or block the event loop while waiting for the writer.
- Give eligible interactive file operations a turn between download imports, so a continuous import backlog cannot starve a manually requested retag or rename. Delayed retries and blocked operations do not stop import progress.

## [2.16.17] - 2026-09-28

### Fixed

- Read the canonical MusicBrainz medium format from both catalog payload casings and select the track's medium number. Retagging no longer replaces cassette or CD metadata with the default "Digital Media" when the catalog stores `Format`, or assigns the first medium's format to every disc.

## [2.16.16] - 2026-09-28

### Fixed

- Verify embedded audio artwork after TagLib writes it and retry through Mutagen when the stored image differs. This fixes Opus imports that previously failed cover-art verification despite a reported successful write.
- Keep completed downloads waiting for import when the queue cleans up unclaimed commands, and pause new download claims once four durable import handoffs are pending.
- Wait for SQLite writer admission before recording cancellation of an active import, so a busy catalog writer cannot drop the cancellation request.
- Judge stalled imports by their latest progress in the import phase, rather than the start of a long download.
- Precache album artwork during artist refresh only for monitored albums, preventing catalog-only albums from growing the media-cover cache automatically.

## [2.16.15] - 2026-09-27

### Fixed

- Wait asynchronously for the shared SQLite write gate when a library scan removes a duplicate-file marker. Concurrent imports no longer make this scan step fail after the synchronous lock timeout.

## [2.16.14] - 2026-09-27

### Fixed

- Skip staged album files outside a command's selected track offers. Provider album downloads can contain extra tracks; importing them left files in the library and then failed because those tracks had no exact offer provenance.

## [2.16.13] - 2026-09-26

### Fixed

- Scope lyric reuse and provider lyric lookups to tracks with accepted matches for the artist, avoiding a provider-table scan for every missing sidecar.
- Use indexed TEXT provider IDs during library file matching and reconciliation. This prevents a full provider scan for each newly discovered audio, video, or lyric file.
- Refresh artist activity while a scan, curation, or download is active, so the artist page releases its busy controls when the command finishes even if an event was missed.
- Check provider tokens every five minutes, allowing Discogenius to refresh TIDAL credentials before tiddl reaches its own refresh window and rejects downloads. Report rejected TIDAL refreshes as errors instead of silently treating them as success.

## [2.16.12] - 2026-09-26

### Fixed

- Copy database backups in one SQLite snapshot step and publish them through a temporary file, preventing command heartbeats from repeatedly restarting large live backups and leaving partial files behind.
- Report album, lyric, and video sidecar progress during artist refreshes, so long metadata backfills do not lose their live workers to the 30-minute no-progress watchdog.

## [2.16.11] - 2026-09-21

### Fixed

- Calculate dashboard library totals in a short-lived read-only worker, keeping HTTP requests responsive on large catalogs. Concurrent requests share the same snapshot calculation.
- Reuse audio candidates within each video-matching pass instead of repeatedly querying an artist's discography. Index video artwork lookups by recording identity.
- Await SQLite writer admission for artist statistics, curation, provider artist identities, catalog video relations, album top tracks, and library metadata file updates.
- Download the exact selected YouTube album tracks when an acquisition plan supplies them, preventing album playlist redirects from downloading a different edition. Preserve the failing track error when later tracks emit warnings.
- Reconcile YouTube imports against the selected tracks and count repeated formats of the same track once, avoiding misleading partial-album totals after retries.
- Distinguish history command IDs from live queue IDs when retrying downloads, so colliding numeric IDs cannot retry an unrelated item.
- Terminate native downloaders and their process groups when their download worker exits, before recovering attempts. This prevents abandoned downloaders from continuing to write or hold provider connections after a worker restart.
- Persist the Remove unmanaged tags setting.

## [2.16.10] - 2026-09-14

### Fixed

- Use indexed provider IDs and batch video candidate offers during refresh, avoiding repeated queries while holding the SQLite writer.
- Await writer admission for import identity, tag supplements, lyric indexes and relations, artwork selection, history, TIDAL account caching, and the affected artist/video refresh writes. Provider requests and file operations stay outside those write sections.
- Read local lyric sidecars during retagging without provider requests. Preserve lyric line breaks and verify native FLAC, M4A and MP3 lyric tags.
- Resolve provider tag supplements through the file's canonical edition and omit ambiguous provider edition context.
- Embed every canonical recording ISRC using native multivalue tags, retain the complete list across catalog refreshes, and compare ISRCs as sets. Replace conflicting M4A ISRC fields and distinguish MusicBrainz recording IDs from release-track IDs during verification.
- Write MP3 recording IDs into Picard's MusicBrainz UFID frame and replace the former custom text frame during retagging.
- Preserve distinct track and edition artist credits, write all artist MBIDs, and correct native barcode, original-date, release-type and MP4 advisory fields.
- Compare and verify music-video tags, skip unchanged files, and include videos in artist retagging. Use exact imported file identities and fail imports when video tagging fails.
- Expose "Remove unmanaged tags" separately from tag writing. Remove obsolete managed fields by default; optionally remove custom tags in the same verified write, preserving cover policy and gapless playback information.
- Show parked downloads as "Waiting to import" without stale import percentages or file counts. Report artwork, lyrics and tag-supplement phases during import.

## [2.16.9] - 2026-09-11

### Fixed

- Treat "waiting to import" as Lidarr's completed-download state: an expired lease there no longer kills the download worker, and a parked import is requeued instead of fail-closed after three watchdog restarts.
- Do not terminate the download worker while another writer holds SQLite. Heartbeats queue behind a long rename commit; that is a blocked worker, not a dead one.
- Commit each renamed file's database row after its move, matching Lidarr `RenameTrackFileService`. A library-wide rename no longer holds one multi-minute transaction that starves downloads and refreshes.

## [2.16.8] - 2026-09-10

### Fixed

- Wait asynchronously for SQLite writer admission during command restart recovery. A busy writer at startup no longer leaves the executor marked as running without actually processing queued jobs.
- Keep command workers running if restart recovery still throws, so queued refresh, rename and retag jobs are not left idle until the next process start.
- Reset executor state when startup fails, and await startup before scheduling the library metadata rebuild. Scheduled-task initialization uses the same writer admission.
- Add regressions for startup contention and recovery that still starts workers. Interrupted imports that may already have changed files still fail visibly rather than replaying unsafe file operations.
- Stop running Interactive Import matching on every unmapped-files list request. The tab now returns the file list immediately; identification stays on the folder action.
- Load album-page videos from that album's tracks instead of scanning the whole video catalogue, and join library editions from the album's editions instead of `ON 1 = 1`.
- Report artist-refresh progress while matching provider releases after tracklists, so a long rematch no longer sits at "fetching tracklists (N/N)".
- Write the edition title into the ALBUM tag and fail download import when canonical tags cannot be applied, so a successful import is not immediately listed as needing retag.
- Add `{Edition MbId}` / `{Release MbId}` naming tokens (and `{mbid-{Edition MbId}}`) for the MusicBrainz release id. Fresh default templates use the edition token.

## [2.16.7] - 2026-09-09

### Fixed

- Await SQLite writer admission for rename commits, retag file facts, import media records and post-import reconciliation. Keep tag writing and media moves outside the admitted database transaction.
- Resolve the selected acquisition plan by library, edition and plan key instead of materializing every monitored edition for a single-edition planning or completion query.
- Keep import file counts and percentages separate from completed download rows. Publish buffered import track progress while persisted progress waits for the database.
- Isolate the canonical retag test database before importing media utilities, and await sidecar relocation in its regression tests.

### Diagnostics

- Log the call site of write transactions lasting at least one second by default. `DISCOGENIUS_WRITE_PROFILE_MS` overrides the threshold; zero disables profiling.

## [2.16.6] - 2026-09-09

### Fixed

- Keep download/import workers alive while terminal updates and handoffs wait for the SQLite writer. Buffer contended progress without blocking the worker, and serialize scheduler ticks and manual task submission through the same gate.
- Index edition barcodes and acquisition dependencies so provider rematching no longer scans the full edition catalogue or dependent file tables for each release.
- Complete the exact album track occurrence after each download and keep command percentages consistent with catalogue track progress.
- Queue all selected album editions in one admitted transaction, preventing a database lock from leaving a partly queued download request.
- Compare selected-track imports with their requested track count instead of the provider's full album, avoiding false partial-download reports.
- Merge compatible YouTube and MusicBrainz video identities atomically, preserving files, edition tracks, recording relations and manual library placement. Reject contradictory provider identity evidence.
- Continue MusicBrainz video discovery when an artist only has YouTube or provider-only video recordings. Exclusive Apple/TIDAL videos retain their own catalogue recording and accepted provider match.

### Validation

- Add active-schema regressions for barcode maintenance, recording merge rollback and a writer held beyond the former worker-failure timeout. Record same-data rematch measurements and successful ten-track Brand New Day import in `docs/STABILITY_VALIDATION_2026-09-08.md`.

## [2.16.5] - 2026-09-07

### Fixed

- Coordinate SQLite writers across command, download and maintenance workers without blocking HTTP while waiting for the writer. Recover abandoned locks and retry failed download recovery.
- Keep worker heartbeats running while leases wait for storage. Apply the same disk-access exclusion to imports, renames and retagging.
- Stop rewriting unchanged search entries and locate changed entries by exact integer identity. Rebuild damaged derived indexes from canonical catalogue rows.
- Speed up dashboard totals and album substring searches on large catalogues while preserving per-library completion and existing search results.
- Preserve original audio until a rewritten file is ready. Report individual rename/retag failures, wait for timed-out media tools to exit, and target retags by exact file identity.
- Keep active imports/downloads above waiting items. Require authoritative queue rows for actions and match track progress by occurrence across persistence and the browser.
- Restore Fluent UI's text and button color steps so brand-colored button labels remain readable.

### Changed

- Buffer command progress in memory and checkpoint it periodically; persist ownership and terminal outcomes immediately.
- Consolidate media rewriting and track-progress handling, remove the retired write-lock protocol, and scope retag statistics updates to affected artists.
- Add tests using the active schema, real worker threads and real media tools. Update browser tests to cover queue refresh identity and active-first ordering.

## [2.16.4] - 2026-09-06

### Fixed

- Validate audio acquisition provider identity and the requested library before organization. Explicit stereo/spatial destinations take precedence over provider source capabilities, and probed audio must match the target slot.
- Keep per-track album fallback within the selected provider. Reject mixed-provider or stale provider-item manifests before downloading or importing.
- Restore recurring download and command supervision. Remove the ineffective import-only wall-clock timeout, observe terminal import cancellation, and wait for command workers to exit before reusing their capacity.
- Match import progress by exact track occurrence and preserve skipped/error states.
- Correct audio bitrate naming units, populate original filenames and canonical medium names/formats, and stop advertising unsupported scene revision tokens.
- Show the number of editions in the album Download button and remove the inactive retagging fingerprint control.

### Changed

- Remove duplicate TIDAL preparation from the download processor and log preparation/transfer timings for successful track attempts.
- Run acquisition planning and composite regression fixtures against the active database schema. Add regressions for acquisition identity, destination selection, progress ambiguity, naming units and supervision startup.

## [2.16.3] - 2026-09-05

### Changed

- **Naming Token Help Modal Visual & Scrolling Polish:**
  - Fixed Fluent UI dialog body grid layout (`"title action" "content content" "actions actions"`) so the modal header title and top-right dismiss button stay cleanly on the top row.
  - Constrained dialog surface height to viewport (`85vh` desktop, `100vh` mobile) with scrollable token list content, ensuring the bottom footer with template input and action button remains permanently visible and sticky.
  - Verified end-to-end interactive token clicking, insertion at cursor position, and real-time settings preview updates via live browser testing.

## [2.16.2] - 2026-09-05

### Changed

- **Lidarr-Aligned Naming Template Engine:**
  - Brought naming token engine to 1:1 parity with Lidarr: added `{Album Year}`, `{Original Year}`, and `{Edition Year}` tokens.
  - `{Release Year}` now faithfully reflects the edition's release date while intelligently falling back to the album/release group first release year when the edition date is absent, ensuring folders are never created missing years.
  - Added Lidarr MediaInfo tokens (`{MediaInfo Simple}`, `{MediaInfo Full}`, `{MediaInfo AudioCodec}`, `{MediaInfo AudioChannels}`, etc.), Quality tokens (`{Quality Full}`, `{Quality Title}`), Original tokens (`{Original Title}`, `{Original Filename}`), and Medium tokens (`{Medium Format}`, `{Medium Name}`).
  - Updated canonical album metadata query to coalesce edition release dates with release group first release dates and resolve missing release group MBIDs.

- **Naming Settings UX & Help Modal Overhaul:**
  - Upgraded naming modal to match Lidarr's experience, featuring interactive Separator (`Space`, `Period`, `Underscore`, `Dash`) and Casing (`Default`, `Lowercase`, `Uppercase`) controls.
  - Live token insertion and previews dynamically adapt to selected separator and case format.
  - Added a sticky bottom dialog footer with live template input tracking cursor position for effortless token placement.
  - Refined clean example previews below inputs (formatted as `Single Track: ...`, `Multi Disc Track: ...`, `Example: ...`).

- **Rename Track Files SQL Fix:**
  - Resolved SQL column and parameter count mismatches in `RenameTrackFileService` by properly projecting `release_group_id` and `album_edition_id` across track files and sidecars and scoping parameters correctly during album rename operations.

## [2.16.1] - 2026-09-05

### Changed

- **Lidarr Task Priority Alignment:**
  - Added `CommandPriority.Interactive = 2` to the command engine. User-initiated interactive operations (`RetagArtist`, `RetagFiles`, `RenameArtist`, `RenameFiles`) now preempt background catalog intake and maintenance tasks (`RefreshArtist`, etc.), matching Lidarr's command queue behavior and eliminating command starvation.

- **Edition-Scoped Retagging & Renaming:**
  - Scoped album retag and rename previews and executions to the active edition tab (`activeTabEditionId`) on multi-edition albums, preventing multi-edition cross-contamination.
  - Eliminated leaky `ProviderItems` cross-joins in `AudioTagService` and `RenameTrackFileService`, isolating tag and path operations strictly to canonical catalog track files and linked edition IDs.

- **Lidarr-Aligned Multi-Value Tag Comparison:**
  - Implemented unordered set comparison for multi-value tags (`genre`, `label`) in `AudioTagService`, matching Lidarr's `ISet<string>` semantics. Tag order differences across delimiters (e.g. `Pop / Rock` vs `Rock / Pop`) are recognized as matching and no longer generate false-positive retag differences.

- **Mobile Tag Diff & Rename Preview Redesign:**
  - Redesigned `RetagPreviewDialog` for mobile screens (`@media (max-width: 640px)`), replacing cramped 4-column grids with a stacked field header and vertical diff container featuring clear color-coded diff badges, eliminating horizontal squeezing.
  - Improved `RenamePreviewDialog` layout on mobile viewports to prevent path overflow and horizontal scroll.

- **Lidarr-Parity Bulk Organize & Retag Modals:**
  - Implemented lightweight confirmation modals for multi-artist selections (`Organize Selected Artists` and `Retag Selected Artists`) matching Lidarr (`OrganizeArtistModalContent.tsx` / `RetagArtistModalContent.tsx`).
  - Added Fluent UI `MessageBar` informational tips guiding users to individual pages for file-by-file previews.
  - Rendered a scrollable artist roster with `Person16Regular` icons and count summaries.
  - Modals dismiss immediately upon action trigger, dispatching interactive background commands and refreshing global activity indicators.

- **Queue & Status Icon Polish:**
  - Normalized semantic status icon dimensions across Queue, Activity, and streaming import modals.
  - Improved real-time track progress reporting during download import processing.
## [2.16.0] - 2026-09-04

### Changed

- **Universal database resilience & mutex timeout expansion:**
  - Expanded SQLite `busy_timeout` to 10,000 ms across connections and PRAGMA settings.
  - Replaced rigid 1-second timeout cliff in `sqlite-write-mutex.ts` with a resilient 15,000 ms wait loop.
  - Enhanced `runWithSqliteBusyRetry` with 5 retry attempts, exponential backoff (100ms to 2000ms), and randomized jitter.
  - Added startup FTS5 self-healing integrity verification and automatic rebuild routine for virtual search tables (`TrackSearch`, `CatalogSearch`).
  - Decoupled auxiliary writes (such as provider account info caching) with non-fatal handlers so background metadata doesn't interrupt active download queues.

- **Lidarr-aligned DiskScanService & audio probing optimizations:**
  - **In-process stereo audio probing:** Removed `.m4a` from unconditional `ffprobe` container extension list in `audioUtils.ts`. Standard stereo `.m4a` tracks (AAC/ALAC, 2 channels) are parsed entirely in-process via `music-metadata` (~7 ms vs ~1,000 ms ffprobe process launch), dropping scan time on large libraries from 15+ minutes down to seconds.
  - **Dolby Atmos precision preservation:** `ffprobe` execution is strictly reserved for spatial audio bitstreams (`ec-3`, `eac3`, `ac4`), multichannel configurations (`channels > 2`), undetermined channel counts, video containers, and spatial library roots.
  - **In-memory artist offer caching:** Added scoped in-memory caching for artist track offers in `library-scan-metadata-match.ts`, eliminating repeated heavy cross-table joins on unmatched tracks during artist scan passes.
  - **Guarded duplicate release:** Guarded `ExtraFileService.releaseDuplicateForRescan` with a read check before write lock acquisition, preventing hundreds of redundant `DELETE FROM ExtraFiles` write transactions on every candidate file.
  - **Batch file verification:** Replaced individual per-file `UPDATE TrackFiles SET verified_at` statements with batched chunk updates during scan verification.
  - **Responsive scan progress reporting:** Implemented dual-throttle progress emissions (every 25 files or 2,000 ms) to guarantee smooth, continuous UI progress updates.

- **In-memory command queue progress & scheduler optimization:**
  - **In-memory progress overlays:** Command progress, subtasks, and track status are now updated in-memory and emitted via SSE immediately, while disk persistence (`UPDATE commands`) is throttled to 5-second heartbeats or terminal status changes (`completed`, `failed`, `cancelled`), reducing command write contention by >90%.
  - **In-memory scheduled task status:** Cached scheduled task definitions and existence checks in memory, eliminating 8 redundant SQLite write transactions on every 30-second scheduler tick (>23,000 write transactions per day eliminated).

- **Universal pre-download contract (All 7 Providers):**
  - Centralized proactive authentication refresh, credential synchronization (`syncCredentials`), and downloader configuration synchronization (`syncSettings`) in `download-processor.ts` prior to delegating to backend downloader processes.

## [2.15.0] - 2026-09-04

### Changed

- **Download pipeline resilience & Lidarr architecture adoption.** Adopted Lidarr's architecture and task processing patterns across download importing, audio tagging, and in-process execution:
  - **Non-fatal audio tagging during import:** Wrapped `AudioTagService.apply` in `try/catch` in `DownloadedTracksImportService` matching Lidarr's `ImportApprovedTracks.cs`. Tag discrepancies or write warnings are now logged rather than aborting the entire album import or rolling back track files.
  - **Import slot & download protection:** Added guaranteed slot cleanup in `DownloadProcessor` across early returns, error handlers, and `finally` blocks to eliminate leaked import slots. Added a 10-minute timeout to off-thread import jobs.
  - **Unexecutable acquisition plan handling:** Guarded download execution against raw `acquisition-plan:` identifiers without track offers, safely falling back to alternative provider offers rather than stalling streamrip or downstream download backends.
  - **Subprocess timeout enforcement:** Added strict timeouts across external subprocesses to eliminate unkillable hangs: 15s for `ffprobe` (metadata probing, audio stream metrics, attached pictures), 60s for `cp` (cross-device filesystem operations), and 300s with `SIGKILL` escalation for `streamrip`.
  - **Watchdog & heartbeat contention elimination:** Eliminated the periodic download worker watchdog and the command loop stale recovery pass. Removed periodic synchronous SQLite lease renewal heartbeats from command worker threads, eliminating writer lockup spikes and false "Command stopped after 3 execution attempt(s): lease expired" aborts.
  - **Event loop cooperativeness:** Added event loop yields (`setImmediate`) every 10 processed files during disk scan indexing (`indexNewFiles`), preventing hundreds of files from starving asynchronous I/O and mutex handoffs.
  - **Complete audio tag mappings & tolerance:** Added container-accurate mappings for `comment`, `itunesadvisory` (`rtng` on M4A, `TXXX:ITUNESADVISORY` on MP3, `COMMENT` on FLAC), and `replaygain_track_gain` / `replaygain_track_peak`. Normalized `release_country` to the primary ISO code matching Lidarr (`release.Country.FirstOrDefault()`), and added semantic floating-point tolerance (±0.02) and newline normalization to `isTagValueEqual`.

## [2.14.3] - 2026-09-03

### Fixed

- **Command watchdog lease expiration crash during long-running tasks.** Resolved premature termination of commands (such as library-wide `RetagArtist`, `MatchArtistProviders`, `CurateArtist`, and download workers) by the watchdog. When a worker advances progress (`updateState` / `updateProgress`), its execution lease is now automatically renewed. Furthermore, `findStaleExecutionLeases` checks if progress has moved within the command's configured `noProgressTimeout` (up to 4 hours for retagging) before considering a lease expired, preventing workers from being killed mid-task during heavy background processing or SQLite write contention.
- **Download queue history chronological timestamp ordering.** Fixed a SQLite string comparison defect in `DownloadQueueQueryService.getQueueHistory`, `CommandHistory`, and `CommandQueueManager.getHistory` where failed jobs serialized with ISO-8601 (`'T'`) sorted above completed jobs formatted with SQLite's default space delimiter (`' '`) on the same calendar day. History queries now order using `datetime(COALESCE(...)) DESC, id DESC` for strict chronological ordering.
- **Task management alignment with Lidarr.** Verified library-wide vs album-level retag execution parity (`RetagArtist` and `RetagFiles` execute identical `AudioTagService.applyByQuery` logic) and confirmed append-only audit trail conventions for failed download attempts and retries.

## [2.14.2] - 2026-09-03

### Fixed

- **MP3 standard ID3v2 date alignment (Lidarr / Picard standard).** Replaced non-standard `TXXX:Original Release Date` user-text frame with official ID3v2 date frames: `TDOR` (Original release time on ID3v2.4) and `TORY` (Original release year on ID3v2.3), fully aligning with Lidarr and MusicBrainz Picard tagging standards.
- **Consistent library retagging.** Removed non-standard `Original Release Date` alias from original date evaluation so any existing MP3 files tagged with the old custom frame are cleanly identified and retagged to standard `TDOR`/`TORY`.
- **ID3v2.3 year precision matching.** Enhanced `isTagValueEqual` and TagLib verification to recognize 4-digit container year matches (e.g. `2012` against `2012-02-17`) for ID3v2.3 files where the specification limits `TYER` and `TORY` to 4 digits, preventing persistent false diffs on re-scans.

## [2.14.1] - 2026-09-03

### Fixed

- **Audio tag writing & verification across all containers.** Fixed tag verification failures on M4A, FLAC, and MP3 files where written tags were flagged as mismatched. Added complete tag extraction in `getCurrentTagValue` for `genre`, `original_date`, `barcode`, `media_format`, `label`, `comment`, `release_country`, `release_status`, `release_type`, and `musicbrainz_*`, properly mapping native MP4 iTunes atoms and metadata lookups. Added semantic tag comparison `isTagValueEqual` to prevent false diffs from delimiter variations or date formatting.
- **Audio tag query performance & deduplication.** Aligned audio tag retrieval with canonical catalog architecture, removing correlated Cartesian joins across `ProviderEditionMembers` and `ProviderTrackMatches` that caused 50+ second query slowdowns and duplicate track rows.
- **MusicBrainz release date precision.** Fixed date comparison in `PostgresMusicBrainzCatalogProvider` (`earlierDate`) so full ISO dates (`YYYY-MM-DD`) are preserved and never downgraded to year-only strings (`YYYY`).
- **Application logger.** Decoupled initial UI log streaming listener and added size-based log file rotation with comprehensive test coverage.

## [2.14.0] - 2026-09-02

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

### Changed

- **Dashboard stats.** The large downloaded counts use default Fluent text
  color. Accent stays on the 16px icons, using the same brand rest step as
  buttons and selected nav (light 100, dark 110).
- **Fluent brand mapping.** One rest step per mode so filled buttons, toggles,
  tab underlines, and icons match: **100 in light**, **110 in dark**. Hover and
  press keep Fluent's distances from that rest (orange, not brown). Type badges
  keep tint polarity (light text on dark fill in dark mode, the reverse in
  light). The dashboard queue count uses the same opaque brand-tint recipe.
- **Artist downloaded count.** Dashboard "Artists" downloaded is artists that
  have at least one audio file, not artists whose entire monitored discography
  is complete.
- **Tracks list paging.** The library Tracks tab pages from `TrackLibraryIndex`
  when that projection is ready, instead of walking every catalog track.
- **Download queue.** Live listing follows Tidarr/qBittorrent: waiting and
  running items only, history separate, no full-table command-payload join.
- **Cover cache.** Refresh no longer fetches Cover Art Archive during MusicBrainz
  hydrate. The default cache is one cover per release group. Edition covers are
  stored only when two or more editions of that group are monitored *and* those
  editions have their own art (a duplicate of the group image is discarded).
  Tag write and folder sidecars use the edition file when it exists, otherwise
  the group cover. Unmonitored "appears on" compilations are skipped.

### Fixed

- **Live command list.** `GET /api/v1/command` asks for queued/started rows
  directly. Newest history no longer hides hundreds of live RefreshArtist jobs.
- **Write Tags per-file timeout.** A hung parse or ffmpeg rewrite of one file
  no longer stalls the whole library job. Each file has 30s, failures are
  recorded, and the worker yields every five files. Tag diff no longer parses
  embedded pictures; embed still uses the MediaCover cache Lidarr-style.
- **Download queue positions.** Queue rank for a page no longer runs
  `ROW_NUMBER()` over every unclaimed wait row. Live list counting uses
  `EXISTS` instead of joining finished command payloads (Tidarr/qBittorrent
  keep the live queue as waiting+running only; history stays separate).
  Finished wait rows are pruned on list. Started-job payloads are loaded
  only for the current page's running items.
- **Composite album covers.** Provider artwork from singles/EPs is not used as
  the album cover when the plan is a composite of companions. A hole stays a
  hole until a real album edition or catalog cover exists.

## [2.13.7] - 2026-09-01

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

After upgrading a library that ran 2.13.6 Write Tags or a collaborator
refresh, restart the process and clear the stuck command queue. Those jobs
enqueued thousands of refresh/match rows and mixed MusicBrainz lookups into
retag.

### Changed

- **Write Tags is local.** Retag no longer looks up MusicBrainz barcodes/ISRCs,
  fingerprints files, or fetches provider lyrics while writing. Those belong
  to refresh and identification. A library-wide retag on 2.13.6 mixed them
  together and stalled the live 500-artist server.
- **Collaborator catalog stays in one refresh job.** Lidarr keeps credits on
  `ArtistMetadata` and membership on `Artists`. Discogenius does the same:
  collaborators get a full MusicBrainz discography (unmonitored, no
  `LibraryArtists` row, no provider matching until you add them) so Search and
  unmonitored artist cards can discover them. That work runs inside the parent
  `RefreshArtist` command, like Lidarr looping artists in one job. It no
  longer enqueues one refresh+match row per credited name.
- **System status unmatched list.** `/api/v1/system/status` returns a count
  and the first 50 unmatched provider artists instead of every row.
- **Library list retries.** Timed-out Tracks/Albums/Videos requests are not
  retried. A retry used to stack a second synchronous SQLite read behind the
  first and take the UI down with it.

### Fixed

- **`/health` stays a liveness probe.** It no longer runs queue/WAL/import
  diagnostics or returns 503 because a command failed. Those snapshots stay
  on `/api/health`. Docker already used `/ping`; reverse proxies that hit
  `/health` will no longer restart a busy process.
- **Cover-cache writes no longer raise SQLite `busy_timeout` to 5s** on the
  HTTP connection. After a cover request, later statements waited five
  seconds on a locked database instead of one.
- **WAL checkpoints left the HTTP thread.** PASSIVE checkpoint still copies
  frames; with a large WAL that stalled `/ping`. The dedicated WAL thread
  already does this work.
- **Track library index rebuild.** Housekeeping can populate `TrackLibraryIndex`
  again. `needsRebuild()` was hardcoded false, so the projection never ran.
- **Dark brand controls.** Dark mode uses Fluent's theme-designer brand text
  (110/120) and a brighter filled brand step, so primary buttons and brand
  badges are orange rather than brown. The dashboard queue badge uses Fluent's
  tint appearance.
- **Settings category nav.** Desktop categories use stock Fluent Nav, including
  the selected left indicator. Item fills stay transparent so UltraBlur shows
  through, and the column no longer grows a horizontal scrollbar.
- **Dashboard stats.** Artist/album/track/video figures use each accent ramp's
  Fluent `colorBrandForeground1`, including the large number, not the raw logo
  hex.
- **Library and dashboard tabs.** Stock Fluent `TabList` medium size, so the
  selected underline matches Word/PowerPoint (`strokeWidthThicker`) instead of
  the thinner small size.

## [2.13.6] - 2026-09-01

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

### Changed

- **Library-wide tag writing.** Selected artists now use Lidarr's bulk pattern:
  one confirmation and one worker command. File-by-file previews remain on
  artist and album pages, where they stay useful without trying to render an
  entire large library in one dialog.

### Fixed

- **Artist retag scope.** Public MusicBrainz artist IDs now resolve to the
  internal `ArtistMetadata` rows referenced by audio files. Library selection no
  longer reports that no tags need writing while the same album shows changes.
- **Large retag commands.** Artist batches read and write each file once, process
  exact `TrackFiles` identities in bounded chunks, and stay below SQLite's
  parameter limit while preserving per-file progress and verification.
- **Edition cover art in bulk retags.** The bulk path uses the same cached,
  edition-specific cover diff, write, and post-write verification as album-level
  retagging, so composite donor artwork is replaced with the selected edition's
  cover.

## [2.13.5] - 2026-09-01

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

### Changed

- **Provider preference updates.** Saving a new provider order marks acquisition
  plans stale without immediately rebuilding a large library. The next global
  curation applies the order, and Download Missing schedules that curation first
  when needed. Queued 2.13.4 plan-rebuild commands drain safely into this flow.
- **SQLite read and diagnostics paths.** Read-only artist, album, and track lists
  use WAL readers instead of joining the writer queue. Health diagnostics now
  report the active cross-worker mutex rather than a separate in-process view.

### Fixed

- **Database lock recovery.** Each worker owns the SQLite write mutex with a
  unique token. A worker crash releases only its abandoned lock after the worker
  has exited, preventing permanent locks and overlapping lease expiry storms.
- **Library routing.** Download planning and execution reject disabled libraries
  and quality profiles that do not match the stereo or spatial source slot. A
  stereo album can no longer be routed into the spatial library.
- **Fallback provenance.** Album and track fallbacks retain the exact provider
  edition occurrence selected for every canonical track. Missing or ambiguous
  contexts fail before download or import instead of attaching files to an
  arbitrary edition.
- **Audio preview fallback.** TIDAL hi-res quality aliases are normalized to the
  backend's canonical spelling. Preview signing may use another accepted,
  available provider match when the planned provider cannot supply playback.
- **Queue removal and scrolling.** Removing an active queue item cancels its real
  download worker before changing command state. Growing queue history no longer
  creates a competing inner scroll container that snaps the page to the top.
- **Canonical import metadata.** Downloaded and manually imported audio is tied
  to the exact `TrackFiles` rows produced by the operation. Canonical edition
  tags and exact-edition artwork are written and verified according to the tag,
  embedded-cover, and folder-cover settings; failures remain visible and
  recoverable instead of completing silently with provider or single metadata.

## [2.13.4] - 2026-08-31

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

### Fixed

- **Settings navigation.** Desktop category rows rest directly on the page
  background again instead of forming an opaque panel. Fluent hover, pressed,
  selected, focus, and forced-colors feedback remains intact.
- **Provider priority.** Acquisition planning now uses the same effective
  provider order shown in Settings, including the factory TIDAL-first order.
  Saving or repairing that order queues a plan-only rebuild, so existing
  monitored editions are re-ranked without running curation.
- **Music-video monitoring.** The Music videos toggle now enables and disables
  the fixed Video library. Disabled videos remain in the catalogue but no
  longer appear monitored or enter Download Missing.
- **Dashboard statistics.** Artists now follow Albums, Tracks, and Videos: the
  large value is complete locally, followed by monitored and catalogue totals.
- **Dark-theme accents.** The Fluent orange ramp has a brighter, less brown
  middle range while retaining WCAG contrast for filled controls and badges.

## [2.13.3] - 2026-08-30

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

### Changed

- **Refresh command scope.** Refresh & Scan now refreshes metadata, matches
  providers, and scans the artist folder without silently curating, downloading,
  renaming, or retagging media. Newly discovered credited artists receive one
  low-priority catalogue onboarding pass; recurring scans do not repeatedly fan
  out through their discographies.
- **Fluent navigation and actions.** Dashboard and Library share stock Fluent
  tabs with consistent icons, focus treatment, and a compact mobile picker.
  Settings uses Fluent navigation, interactive cards use Fluent elevation, and
  activity icons, album-edition tabs, page spacing, and disabled artist actions
  follow the same responsive and accessible layout rules.
- **Edition artwork.** Imported sidecars, embedded covers, backfill, organizer,
  and edition APIs now resolve artwork for the exact MusicBrainz release. Album
  hero and list artwork remains release-group scoped.

### Fixed

- **Video identity and classification.** Cross-provider matching better
  separates official, live, lyric, visualiser, and remix performances while
  still converging equivalent provider offers. Album placement only uses valid
  audio relationships and preserves one selected video per album track.
- **Queue titles.** Track disambiguation is included in download and activity
  titles, so similarly named tracks such as a song and its commentary remain
  distinguishable.
- **Long media filenames.** Tagging, transcoding, rename, and backup operations
  use short sibling temporary names. Apple Music videos with long source titles
  no longer fail at import with `ENAMETOOLONG`.

## [2.13.2] - 2026-08-28

Schema 46 is unchanged. Existing 2.12.x and 2.13.x databases do not need a
reset.

### Added

- **Album-aware video placement.** The video page now keeps one card per
  release group in "Appears on". The folder action selects the exact monitored
  edition and stereo-library root, and opens a radio menu only when that album
  has several valid destinations. Unmonitored albums stay behind an explicit
  reveal instead of flooding the page. Placement considers every exact audio
  relation, and manually taking an occupied album slot moves the previous video
  to the Video Library without unmonitoring it.

### Changed

- **Mobile Library controls.** Artists, albums, tracks, and videos remain
  visible as compact Fluent tabs. Import, selection, sorting, filters, and view
  options move into one actions menu instead of forming a second toolbar row.
- **Artist actions.** Monitoring policy stays under the Monitored button. The
  mobile overflow no longer duplicates those controls or presents "Delete
  artist" as a second name for unmonitoring. File deletion remains an explicit
  action.
- **Metadata copy.** Tag-writing choices now say when they apply. The sync
  policy also tags manually imported files, and fingerprinting copy states that
  AcoustID runs only for audio still missing a MusicBrainz recording ID.

### Fixed

- **Video offer identity and ranking.** YouTube album-track counterparts no
  longer copy the audio-only `YOUTUBE_LOSSY` tier into video resolution. Refresh
  repairs existing rows by probing the real height, so FHD YouTube AV1/VP9
  offers rank above equal-resolution H.264 offers. Distinct same-provider IDs
  with incompatible known release dates stay separate instead of hiding a
  remix or alternate cut behind the main video. Provider matching now compares
  sibling offers directly, uses stable provider evidence instead of write order,
  and iterates specific variants before generic titles. Refresh converges legacy
  official/live mix-ups into the correct cross-provider recording clusters.
- **Video artwork.** YouTube stills are derived from each video's own watch ID.
  Refresh corrects legacy related-video thumbnails, replaces the cached source,
  and makes stable cover aliases revalidate rather than caching wrong artwork
  for a year. Video-recording merges also preserve the stronger accepted match
  decision.
- **Artwork and playback proxies.** The SSRF-safe pinned DNS lookup now follows
  Node 22's `all: true` callback contract. HLS segments and remote artwork no
  longer fail with `Invalid IP address: undefined`.
- **Manual import and cleanup.** Curation no longer deletes files or sidecars as
  a side effect. Cleanup stays in explicit removal and housekeeping workflows,
  while manual imports keep the configured tags and file identity.
- **Provider refresh provenance.** Audio capability refreshes now update stable
  variant rows and retire missing tiers instead of deleting rows referenced by
  acquisition plans. Live artist refreshes no longer hit a foreign-key failure.
- **Refresh workflow state.** Artist pages remain busy through provider
  matching and the artist-scoped disk scan, preventing a second overlapping
  Refresh & Scan run.
- **Concurrent database writes.** SQLite statements that write through
  `get()` or `all()` (including `INSERT ... RETURNING`) now use the same
  cross-worker mutex as `run()`. Metadata backfill no longer exhausts retries
  when provider refreshes are writing concurrently.
- **Dashboard Activity.** Status and command icons have a full-width Fluent
  leading slot, queued work uses the same neutral clock in Activity and Queue,
  and retry buttons use the matching 20-pixel action size. Mobile and desktop
  rows no longer clip the icons.

## [2.13.1] - 2026-08-26

Schema 46 is unchanged.

### Fixed

- **Local playback.** Album and artist track lists now play the imported
  library file when one exists. The player no longer starts an Apple Music HLS
  preview (409 then 500) for a track that already has a local HIGH/MAX copy.
  Missing `file_type` on a TrackFile is treated as audio, matching the quality
  column. Provider preview failures return 502 instead of a generic 500.
- **Upgrade stampede.** Settings MAX no longer queues a re-download of a 16-bit
  / 44.1 kHz lossless file when the provider cannot offer hi-res. Unknown source
  quality is no longer treated as “can reach cutoff,” so a quality save cannot
  enqueue SoundCloud lossy or Deezer against an existing FLAC.
- **Video tags and NFO.** Video retagging left-joins artist metadata so files
  without `artist_metadata_id` still get titles and MusicBrainz IDs. Video NFO
  sidecars resolve the artist name from the catalog MBID instead of writing
  `Unknown Artist`.
- **Official Audio / VEVO News.** `VEVO News` is classified with Visualiser
  (off by default). Official Audio already shares that filter. Changing video
  folder layout now queues Curate Library so inline placement can actually be
  written.
- **Duplicate album folders.** Folder names strip `{mbid-…}` before matching.
  Artist disk scan also reads a release MBID from the album folder when tags
  omit it. With “Remove unmonitored files” on, housekeeping deletes leftover
  `Title (year)` siblings once `Title (year) {mbid-…}` holds the imported copy
  (those leftovers were UnmappedFiles, so prune never saw them).
- **Unmapped catalog folders.** Credited-scope artist folders that already
  match catalog metadata (`Marshmello {mbid-…}` next to monitored Bastille) are
  scanned and imported instead of parked on Unmapped. Scan does not auto-monitor
  those associated artists, so their discography is not queued. Truly unknown
  folders stay on Unmapped for Manual Import. Already-imported paths are not
  rewritten as Unmapped during a root scan.
- **Search.** Typing an artist name prefers that artist’s own albums over
  tribute/featured titles. Same-name MusicBrainz artists show disambiguation.
- **Activity noise.** Failed `file.artist_id` video-retag jobs from before
  2.13.0 are deleted on startup and during housekeeping so health is not
  permanently degraded.

### Changed

- **Dashboard counts.** Artists headline is monitored membership. Detail lines
  say `complete` and `catalog` so associated-artist catalog rows are not
  mistaken for extra library artists.
- **Embed album covers.** Settings → Metadata has an explicit toggle for
  embedding cover art in files (the previous `quality.embed_cover` default was
  not in the UI). Album reviews still embed in the comment tag when tagging
  runs.

## [2.13.0] - 2026-08-26

This release keeps schema 46. Existing 2.12.x databases do not need a reset.

### Added

- **Album reviews and artist biographies.** Provider editorial text is stored
  during matching and refresh, blank catalog responses no longer erase it, and
  album retagging can embed the saved review.
- **Manual-import completion feedback.** Queued imports now report their real
  completed, failed, or cancelled result from the command worker and refresh
  Unmapped Files and Activity only when the worker reaches a terminal state.

### Changed

- **Fluent theme semantics.** Tabs, toggles, buttons, focus states, and selected
  navigation icons use Fluent v9's light/dark token mappings from one accessible
  orange ramp. Artist, album, and video detail pages derive that ramp from their
  artwork. The four-color search underline appears only while the field is
  focused or open; dashboard stats keep the media-type accent colors used by
  badges.
- **Compact headers and mobile category menus.** Page headers stay flush with
  the app bar. Library and Dashboard category lists collapse to a menu on
  phones, with icons in the menu only. Album editions remain one-line,
  scrollable tabs; Settings provider capabilities stay with the provider name
  before actions wrap.
- **Fluent depth and status artwork.** Interactive cards use tokenized resting
  and hover elevation without a lift. Queue and Activity use balanced 24px
  status/action slots, while media and quality badges follow Fluent's
  small/medium/large metrics.
- **Manual-import clarity and accessibility.** Destination controls stack on
  phones, every checkbox and select has an accessible name, and normal UI copy
  uses library, album edition, and track instead of internal identity terms.
- **Monitoring defaults.** Published Compose deployments now run automatic
  monitoring and the scheduler by default, matching the app's documented setup.
- **Smaller dependency surface.** Removed unused HTTP-proxy and list-
  virtualization packages and updated Axios, music-metadata, React Router, and
  patched Express transitive dependencies.

### Fixed

- **Manual imports on schema 46.** Audio and video imports write the numeric
  `ArtistMetadata.id` foreign key while retaining the MusicBrainz UUID as
  canonical metadata. Imports no longer disappear from the modal before their
  queued command actually succeeds.
- **Video download imports.** Video retagging now joins
  `TrackFiles.artist_metadata_id`; the stale `artist_id` column reference was
  the cause of the failed TIDAL and Apple video imports shown in Activity.
- **System backups.** List, create, download, and delete work in the ESM API,
  accept only Discogenius backup filenames, and have active route coverage.
- **Header actions and copy.** Artist actions no longer stretch off-screen,
  album/video/artist monitoring consistently says `Monitored`, and album split
  controls use the compact Fluent chevron.
- **Queue badge overflow.** The dashboard nav badge caps at `99+` instead of
  stretching the app bar when thousands of jobs are queued.
- **Dashboard header actions.** Header buttons use short labels (Refresh, Scan,
  Curate, Download) so the title and actions stay on one row instead of
  overlapping. Full names remain on the tooltip and accessible name.
- **Filter labels.** The Filters control keeps `Filters (1)` on one line instead
  of wrapping in a squeezed action slot.
- **Malformed media Range requests.** Local file streaming validates byte
  ranges, returns 416 for unsatisfiable grammar, and does not write a second
  error body after headers have already been sent.
- **Metadata preservation.** Artist and album refreshes no longer replace saved
  biographies or overviews with empty catalog values.

### Security and deployment

- Media probing, conversion, and ownership commands pass file paths as process
  arguments instead of interpolating shell input.
- Remote artwork proxying uses public-network DNS pinning, redirect and timeout
  limits, a raster image allowlist, and a 10 MB streaming cap.
- The published Compose example stores SQLite on a Docker-managed `/data`
  volume, documents reset consequences, and digest-pins the Apple Music wrapper.
  Rebuilding the Discogenius API leaves the wrapper's authenticated session
  running.

## [2.12.2] - 2026-08-25

This patch keeps schema 46. An existing 2.12.0 or 2.12.1 database does not
need another wipe.

### Changed

- **Queue status checks.** Download finished still uses the filled brand
  checkmark. Import finished uses the green Color check. Color glyphs draw one
  pixel larger and filled glyphs one pixel smaller in the same 16px slot, so
  mixed rows share one visual size. Activity and import-history rows use Color
  artwork for completed, warning, failed, and waiting states.
- **Fluent brand tokens.** Dashboard tabs use default Fluent coloring. Stats
  still use the artist, album, track, and video accent colors, same as
  media-type badges. The search bar keeps the four-color brand underline.
- **Page headers.** Layout and detail pages drop a spacing step so the header
  is not a second empty band under the app bar.

### Fixed

- **yt-dlp 403 on track downloads.** Audio and video jobs request
  `www.youtube.com/watch?v=...` over IPv4, skip the android_vr client whose
  googlevideo URLs 403, retry fragments, send the stored browser User-Agent,
  and keep the youtube.com cookie family, including host-only
  `music.youtube.com` cookies mirrored onto `.youtube.com`. An existing
  cookies.txt is rewritten on the next download so this does not require a
  re-paste.
- **Mobile header actions.** Dashboard, artist, and album toolbars keep four
  equal slots on a phone. Labels wrap inside the slot, extras go in More, and
  the album Download button no longer grows with the edition count.

## [2.12.1] - 2026-08-25

This maintenance release tightens the 2.12 interface, monitoring flow, local
file reporting, and container footprint. It keeps schema 46 and does not require
another database reset for an existing 2.12.0 installation.

### Added

- **Track explicit markers.** When the selected provider track is known to be
  explicit, the track title shows a larger high-contrast `E` marker before its
  optional video action.
- **Local audio fact repair.** Library scans probe tracked audio files that are
  missing technical facts and restore codec, duration, bitrate, sample rate,
  bit depth, channels, and an honestly derived local quality tier.

### Changed

- **One-click artist monitoring.** The redundant library picker is gone.
  Monitoring always includes Stereo and follows the Spatial and Video feature
  switches in Settings; pause, new-release policy, and unmonitor remain in the
  monitored-state menu.
- **Fluent theme and responsive polish.** Controls use the semantic Fluent brand
  ramp while the search gradient and Dashboard accents remain vivid. Edition
  tabs reserve selected-label width without wrapping, detail headers use tighter
  spacing, Dashboard actions stay stable between tabs, and Settings provider
  cards wrap actions before quality badges.
- **Smaller runtime image.** Disabled Amazon and Spotify downloader environments,
  redundant package-manager files, source trees, and an unnecessary Mutagen
  virtual environment are no longer shipped. The image is about 102 MB smaller
  while retaining every currently enabled provider backend and media tool.

### Fixed

- **Missing local quality badges.** Album track rows now fall back to imported
  file quality, and a scan repairs older rows whose media facts were discarded
  during relinking. Bastille's previously ambiguous Volume 2 track 4 is retained
  and correctly reported as 24-bit FLAC/Max.
- **Monitoring copy and accessibility.** Artist state consistently says
  `Monitored`, the action no longer opens a broken scope dialog, and automated
  browser coverage verifies the enabled-library request and absence of the old
  confirmation step.
- **Mobile layout stability.** Dashboard headings remain centered and its header
  actions keep a two-line-or-shorter height when Queue and Activity change the
  page scrollbar. Settings top spacing and narrow provider-card ordering are
  consistent with the shared detail layout.

## [2.12.0] - 2026-08-25

Discogenius now has one canonical MusicBrainz artist identity and explicit
per-library membership. This is schema 46 with no compatibility migration:
**stop Discogenius and wipe/recreate its SQLite database before upgrading from
2.11.x or older.** Provider credentials and the Apple wrapper session remain in
`config/` and do not need to be removed.

### Added

- **Per-library artist monitoring.** Choose the Stereo, Spatial, and other
  applicable libraries independently, with `all`, `new`, or `none` policy per
  membership. `none` pauses acquisition without removing the artist.
- **Exact multi-edition navigation.** Albums monitored as non-nesting editions
  expose accessible, compact track-list tabs. Providerless monitored editions
  retain their Stop monitoring action.
- **Accessibility foundations.** Route focus and announcements, skip navigation,
  semantic headings and grids, keyboard-safe cards and overflow controls,
  forced-colors/reduced-motion support, contrast-tested themes, and automated
  axe browser coverage.
- **Operational diagnostics.** Public liveness is intentionally minimal while
  authenticated health reports database integrity, queue, paths, tools, and
  provider readiness.

### Changed

- **One artist identity.** Catalog facts live on `ArtistMetadata`; library
  membership lives on `LibraryArtists`. The retired `Artists` and
  `ManagedArtists` tables and their dual-writer assumptions are gone.
- **Unmonitor means absence.** Removing an artist deletes the selected
  `LibraryArtists` row. Catalog albums, editions, tracks, and recordings remain
  separate from per-library curation.
- **Acquisition remains provider-coherent.** A plan may combine compatible
  editions from one provider, but never builds a TIDAL + Deezer-style composite.
- **Track monitor actions were removed.** Tracks inherit album/edition curation;
  the retired track-monitor route and bulk mutation no longer silently change
  album state.
- **Fluent visual system.** Navigation uses filled brand icons for hover/current
  state without a permanent outline, cards use Fluent elevation without lift,
  brand ramps are consistent in light/dark themes, and mobile Album, Dashboard,
  Settings, edition tabs, and manual-import tables use tighter responsive layouts.
- **Lean playback loading.** HLS uses the light distribution and the player is
  isolated from file-maintenance bundles.

### Fixed

- **Canonical identity throughout runtime workflows.** Scan, organize, import,
  provider matching, command references, statistics, and fallback paths carry
  MusicBrainz identities or exact typed database IDs instead of guessing from a
  provider ID. Credited-artist refreshes no longer pair a name with an unrelated
  numeric provider artist.
- **Typed provider and file identity.** Every provider join includes provider +
  entity type, edition occurrences remain contextual, queue uniqueness includes
  media kind/provider/slot, and imports report the exact file row they produced.
- **Exact edition monitoring.** Edition API state comes from `LibraryEditions`,
  not the release-group wanted flag, and monitored editions stay removable when
  their current provider offer disappears. Manual and scheduled acquisition
  execute every current plan for every monitored edition.
- **Selected video offers stay authoritative.** Album video cards, quality
  badges, and downloads now use the exact persisted provider offer. Missing or
  stale selections show no provider badge instead of falling back to an
  unrelated higher-ranked offer.
- **Import review correctness.** An ampersand-only album title no longer
  normalizes to empty, so Bastille’s 14-track `&` release groups correctly.
  M4A/ALAC files with implausible parser values are re-probed with ffprobe, fixing
  1 Hz / 16-bit rows for genuine 96 kHz / 24-bit audio.
- **Import and Activity usability.** Provider artwork uses compact lazy-loaded
  thumbnails and incremental rendering; queue, activity, history, and import
  states share semantic Fluent icons; manual-import columns remain stable and
  horizontally scroll on narrow screens.
- **Apple wrapper resilience.** The sidecar reuses its mounted authenticated
  session across wrapper and Discogenius restarts, validates live ports before
  reporting success, waits through startup grace, and writes supervisor status
  atomically.
- **Security hardening.** Authentication and playback tokens use strict signed
  validation and expiry, login is throttled, HLS sessions are registered, range
  requests are validated, CORS/headers are constrained, and remote media fetching
  guards DNS, redirects, and private-address SSRF paths.
- **Queue and database responsiveness.** Long reads are bounded and indexed,
  synchronous SQLite work yields where appropriate, command ownership/leases and
  recovery fail closed, and slow-query patterns that stalled the Node event loop
  were removed.

## [2.11.0] - 2026-08-22

Video recordings are MusicBrainz and/or YouTube catalog rows. Providers match
onto those rows instead of being the identity. Low/Normal quality is a native
lossy cap. Apple 24/48 stays Max unless you turn on downconvert.

### Added
- **YouTube video listing is core catalog, not the download plugin.** RefreshArtist
  pulls public ytmusicapi artist videos into `Recordings.youtube_video_id` even
  when YouTube Music is disconnected or has no cookies. Cookies stay for
  download. Missing Python/ytmusicapi is logged and does not fail the refresh.
- **Schema 44 `Recordings.youtube_video_id`.** Video identity is an MBID, a
  YouTube watch id, or a last-resort `provider_catalog` mint. MusicBrainz-only
  videos (no YouTube twin) are valid Apple/TIDAL match targets.
- **Also downconvert existing files** (Settings, Monitoring). Off by default.
  Lowering preferred quality keeps higher-quality files unless this is on.
- Settings category list stays under the desktop app bar instead of jumping on
  first scroll.

### Fixed
- **Bad Blood X showed 31/33 because two Apple tracks never matched.** Disc 2
  "Pompeii (live from Studio Brussel)" and "Laura Palmer (Dan's Bedroom demo)"
  are the same recordings as Apple's "Live At Studio Brussel / Acoustic" and
  "Racing Heart Demo". Online catalog strips ISRCs, so matcher v3 treats live
  at/from/in as one venue and tries sibling-edition titles of the same
  Recording.

### Changed
- Low/Normal keep native lossy files (no second AAC/Opus generation). Leftover
  lossless converts to Opus 96 kbps (Low) or 160 kbps (Normal) when downconvert
  is on. High still treats Apple 24/48 ALAC as Max unless that toggle is on.
- SoundCloud omits DRM, SNIP, and Go+ encrypted-HLS tracks from offers instead
  of matching undownloadable official shells.
- Catalog refresh links standalone MusicBrainz videos to studio audio. Live
  videos do not attach to studio-only recordings.

## [2.10.3] - 2026-08-22

Metadata toggles delete the sidecars they turn off, and a Servarr artist
refresh no longer dies because musicbrainz.org is down.

### Fixed
- **Turning off NFO/covers/lyrics in Settings did not use the same prune as
  artist curation.** `OrganizerService.pruneDisabledMetadata` still selected
  album covers with `album_id`, a column MetadataFiles does not have, so a
  cover-off prune could throw before NFO rows were deleted. ConfigPrune now
  calls `LibraryFilesService.pruneDisabledMetadataFiles` for every artist, the
  same path CurateArtist already used.
- **Servarr RefreshArtist failed when musicbrainz.org returned HTTP 503.**
  Credited-release discovery fell through to the public MusicBrainz website
  whenever the active catalog had no `getCreditedReleaseGroupsForArtist`.
  Servarr has no such browse; credits now stay empty there. Local MusicBrainz
  still loads them from Postgres.

## [2.10.2] - 2026-08-22

Album unmonitor now deletes that album's files when Remove unmonitored files
is on, including duplicate extras in the same folder. Scan matches anniversary
editions, tokenless videos, and edition titles in search.

### Fixed
- **Unmonitoring an album left Heartache duplicate `.mp3` extras on disk.** The
  Settings toggle "Remove unmonitored files" only ran after edition-picker
  removal and artist curation, not after the album or track monitor switch.
  Unmonitor now prunes that album's TrackFiles and leftover extras in the same
  folder (the Pt. 2 `.mp3`s beside imported `.m4a`s).
- **Heartache Pt. 2 leftover `.mp3`s sat in Unmapped as unexplained duplicates.** They are the same recordings as the imported `.m4a`s. Scan now attaches them as duplicate extras on the existing TrackFile (Lidarr keeps extras unless you delete them) so they leave Unmapped and show in file tools. `upgrade_existing_files` still defaults off; we do not delete extras silently.
- **Bad Blood X `103` / `202` Things We Lost stayed Unmapped.** Apple tags the group title "Bad Blood" while the folder is the anniversary edition, and the 10th-anniversary disc/track numbers do not match the original. Scan now prefers the album-folder edition title and uses `{medium}{track}` filenames the way Lidarr does. `(Abbey Road sessions)` is a different recording from the studio cut, so `202` imports onto disc 2 instead of attaching as a duplicate of `103`. Duplicate extras are re-evaluated on the next scan so a matcher fix can promote them.
- **Inline `Living-video.mp4` without `{TIDAL-id}` stayed Unmapped.** Token matching is only a fast path. Scan matches videos from tags, duration, title, album folder and catalog recordings, so a file downloaded elsewhere still imports.
- **Artist-scoped album search missed edition titles.** `All This Bad Blood` found nothing because search keyed only off the release-group title `Bad Blood`. Album search now matches edition titles as well.
- **MusicBrainz host `localhost` inside Docker is the container, not a LAN mirror.** The Settings field already stored a host; the hint now says to use the MusicBrainz-docker IP (for this setup `192.168.1.100`) rather than localhost.

## [2.10.1] - 2026-08-21

Wipe-and-import leftovers now bind to the selected edition, unmonitor cleanup
deletes that edition's files without ghost TrackFiles, and on-disk `{TIDAL-id}`
videos import once ProviderItems exist.

### Fixed
- **Library scan left anniversary-edition tracks Unmapped when the release-group title differed.** `101 - Pompeii MMXXIII.m4a` sat in Bastille's Bad Blood X folder (catalog disc 1 track 1) while siblings imported, because scan compared Apple's album tag to the group title "Bad Blood" and pinned offers to All This Bad Blood. Scan now matches edition titles and album-folder siblings the way Lidarr does, and will not attach a leftover extra to a different release group.
- **Existing files bound to an unmonitored sibling edition because scan runs before curation.** `101 - Pompeii MMXXIII.m4a` imported onto a Bad Blood X MusicBrainz release that was not the library's selected edition. After disk scan and CurateArtist, TrackFiles now rebind onto the unique monitored edition that carries that recording. Unmonitor prune does not rebind, so it can still delete the edition the user just dropped.
- **A second album copy of the same recording stayed Unmapped as a "duplicate".** Of the Night on All This Bad Blood and Joy on Grace Note were blocked because Heartache / the Joy single already owned the recording. Duplicate leftovers are same-folder extras (mp3 beside m4a); a different album keeps its own TrackFile.
- **Unmonitoring an edition left ghost TrackFiles after the folder was wiped.** Hole-fill kept four All This Bad Blood rows while leftover-folder cleanup deleted the files. Prune now removes every file of an unmonitored edition when "Remove unmonitored files" is on, including copies that could have filled a hole on the remaining edition.
- **Already-on-disk music videos stayed Unmapped even after the TIDAL video existed in ProviderItems.** `{TIDAL-25701976}` in the filename is a unique (provider, id) token; scan now resolves that token directly instead of requiring the video to also pass artist-folder credit scope.

## [2.10.0] - 2026-08-21

Library pages stay usable during a bulk metadata refresh, and searching a
name that two MusicBrainz artists share no longer hides both of them.

### Fixed
- **Library scan skipped cover.jpg and album.nfo backfill.** Refresh & Scan /
  library-scan set `skipMetadataBackfill` from the catalog hydration phase, so
  gap-fill folders (All This Bad Blood 2012, Heartache Pt. 1, Give Me the Future)
  kept audio and never received NFO/cover. Disk scan now always writes missing
  sidecars and embeds the canonical MediaCover; Docker liveness is `/ping` so a
  diagnostic `/health` warning cannot fail Compose.
- **Monitored edition folders stole each other's cover.jpg and album.nfo.**
  Sidecars were treated as one singleton per release group, so writing Bad Blood
  X deleted All This Bad Blood's cover (and the reverse for NFO). Each monitored
  edition folder now keeps its own canonical MediaCover copy and album.nfo.
  Unmonitored leftover extras in those folders are removed when "Remove
  unmonitored files" is on.
- **Library scan left tagged mixtape rips in Unmapped Files.** Other People's
  Heartache, Pt. 2 already existed in the MusicBrainz catalog with 11 tracks,
  but scan would only auto-import a file that hit a provider offer. SoundCloud
  had imported some sibling `.m4a`s, so Dreams / Free / the numbered Pt. 1
  titles (`01. ADAGIO FOR STRINGS (ft. Maiday)`) never matched. Scan now
  matches album+track tags to the canonical catalog the way Lidarr does, and
  strips a leading track index from tagged titles.
- **Manual Import search dropped the album the guess had just found.** Refreshing
  mappings searches with an artist filter and compared the raw title, so
  `Other People's Heartache, Pt. 2` (ASCII apostrophe) missed the catalog's
  curly-apostrophe title. Artist-scoped album search now tokenizes like the
  global search box.
- **The live download queue no longer falls back to leftover Download*
  commands.** Waiting and in-flight work is the DownloadQueue wait table
  (Lidarr Queue / qBittorrent transfer list). Commands are only the claimed
  worker job. An empty wait table is an empty Active queue; History still
  lists completed and failed commands. The download worker no longer starts a
  Download* command that has no wait row.
- **GET /tracks tests raced the async list handler.** Two suite tests
  asserted `res.body` before `json()` ran. They now await the handler.
- **Imported files bound to an unmonitored sibling edition.** Basket Case
  and SAVE MY SOUL landed on a provider-matched MusicBrainz release that
  was not the library's selected edition, so completion stayed 0% with the
  file on disk. Identity now remaps to the unique monitored edition that
  carries the same recording, and upsert writes that `track_id`.
- **Album page always said an album was 0% downloaded.** List/artist cards
  already used library completion stats; the album page and getAlbum
  hardcoded `downloaded: 0`. Basket Case stayed unmarked after a successful
  FLAC import. Those endpoints now use the same stats.
- **Switching video layout to separated renamed Living inside the stereo
  album folder.** Expected-path used the file's current `library_root`, so
  an inline `.mp4` stayed under stereo-music with video-filename tokens.
  Separated layout now always targets the video library.
- **The live download queue listed leftover failed commands once the wait
  table was empty.** Wait-row pages already hid failed claims; the command
  fallback still treated `failed` as active, so The Spirit / Temptation /
  Madan stayed on GET `/queue` after later retries succeeded. History still
  keeps those rows.
- **File location offered "Beside Pompeii (Bad Blood)" twice.** Two
  monitored editions of the same album produced two identical menu rows.
  The menu now keeps one option per album, the representative edition.
- **Album import died with FOREIGN KEY when one TIDAL release matched two
  MusicBrainz groups.** Joy (Bakermat) is accepted against two editions;
  the organizer required every match to agree, resolved no artist, and
  wrote TrackFiles with an empty `artist_id`. Import now uses the job's
  release-group MBID to pick the managed artist.
- **Embedded lyrics verified as dirty immediately after a successful write.**
  music-metadata parses FLAC `LYRICS` into timed objects and the retag
  checker compared that comma-joined parse to the LRC string we wrote.
  Verification now reads the native tag.
- **Full-album imports failed as hybrid when one offered track missed.**
  Album-mode jobs still attach `trackOffers` for tagging; the importer
  treated any offer list as a hybrid job and refused 23/24. Only
  `acquisitionMode=trackOffers` hard-fails a shortfall now.
- **Failed download wait rows blocked the same acquisition plan forever.**
  Startup recovery now drops wait rows whose command already failed, not
  only completed or cancelled ones.
- **Download Missing queued a second copy of a video that was already
  downloading.** The artist-page Download button keys the wait row by
  provider id; Download Missing keyed it by recording id, so the same
  TIDAL video could sit in the queue twice. Video wait rows now collapse
  on provider id either way.
- **YouTube Music album ingest aborted on a missing ProviderItems row.**
  Replacing edition members now skips members whose item id is gone
  instead of failing the whole artist refresh with FOREIGN KEY.
- **A transient CatalogSearch FTS checksum mismatch left /health on 503
  for 24 hours.** CheckHealth now rebuilds the search indexes and
  re-runs quick_check before recording the deep-audit result.
- **Settings toggles announced only as "on".** Fluent Switch inputs
  next to Spatial audio, Download music videos, and the other settings
  rows had no accessible name. They now use the row title.
- **SQLite writes are serialized like Lidarr, not retried per route.**
  Lidarr's three command threads use WAL + `BusyTimeout = 1000ms` and
  almost never surface "database is locked" because they do not overlap
  writers. Discogenius now takes a process-wide writer mutex on every
  `db.run` / transaction (workers block, HTTP awaits without freezing
  the event loop). Per-handler SQLITE_BUSY retry loops are no longer
  the strategy.
- **Download Missing filled the queue but nothing started downloading.**
  Wait-table rows have no command until the download worker claims them,
  and that worker only woke on Download* COMMAND_ADDED. It now also
  kicks on the wait-queue change event.
- **Command workers kept the boot-time catalog source after Settings
  switched to local MusicBrainz.** Each job already cleared the config
  cache; it now also re-resolves the catalog registry so Refresh Artist
  uses Postgres instead of Servarr + musicbrainz.org.
- **Settings writes failed with SQLITE_BUSY while refresh workers held the
  write lock.** Config and monitoring persist in SQLite; they now wait
  on the writer mutex like other mutations, and leftover SQLITE_BUSY
  is HTTP 503 instead of a 500.
- **Cancelling a running command returned HTTP 500 while SQLite was busy.**
  Command DELETE waits on the writer mutex like other operator writes.
- **The download queue listed failed albums ahead of waiting work.** Leftover
  claimed rows whose Download* command had failed sorted above waiting
  albums, so the first page was Afterlife failures and move-to-top looked
  like a no-op. The live queue now shows started then waiting rows only.
- **Rename preview left TrackFiles without an album id.** The TrackFiles
  union forced `album_id` to NULL even when the file had a canonical
  release-group MBID, so artist rename grouping could not attach an album.
- **Housekeeping logs omitted unmonitored-file prune counts.** Console
  output now includes that total when files were removed.
- **Library lists read membership tables, not a rebuilt index.** Lidarr
  pages `Albums` / `Tracks` (which *are* the library) and lets SQLite keep
  ordinary indexes current on write. Discogenius was DELETE+rebuilding
  `AlbumLibraryIndex` / `TrackLibraryIndex` whenever membership or files
  changed, which locked the live database for minutes. Album and track
  library pages now start from `LibraryAlbums` / `LibraryEditions`. Update
  Library Metadata no longer rebuilds those projections. Manual Import
  search with an artist filter no longer falls back to other artists'
  albums when that artist has no album of the same title.
- SQLITE_BUSY on retry-safe commands (Rescan Folders, Refresh Artist) is
  re-queued instead of failed; rename/retag still fail closed. Rename
  Apply and video placement enqueue retries SQLITE_BUSY instead of
  returning HTTP 500. Album monitor, edition selection, representative,
  and acquisition-plan writes retry the same way; leftover SQLITE_BUSY
  is HTTP 503 instead of a 400 that looked like a client error.
- **Download Missing stayed disabled on scanned artists.** `needs_scan`
  was true whenever metadata was due for a scheduled refresh (two days
  for active artists), so the artist page treated Bakermat as never
  ingested and hid downloads behind "Get metadata first". The flag is
  now only true when `last_scanned` is empty; the UI also trusts a
  present scan timestamp or album cards.
- **Global search kept neither MusicBrainz artist when two shared a
  name.** The duplicate filter treated any same-name sibling as a
  provider-only clone, so Bastille the band and Bastille the electronic
  alias both disappeared. Provider-only rows are still suppressed when an
  MB-linked namesake exists. Artist search also falls back to `LIKE` when
  FTS is empty.
- **A failed code-split chunk left the app on "Something went wrong"
  until a hard reload.** `React.lazy` caches the rejected import, and the
  one-shot chunk-reload guard never cleared after a successful load.
  Route chunks retry, Try Again recovers from a chunk error, and a
  successful import clears the guard.
- **Download progress writes could native-crash the API.** Flushing
  buffered download state from a timer while a command worker held a
  multi-second SQLite write made better-sqlite3 abort with
  `v8::ToLocalChecked Empty MaybeLocal`. Progress ticks now skip while
  the process write lock is held. Lightweight health also no longer
  treats empty library-projection markers as stale.
- **Album Local Files showed two stereo qualities for one recording.**
  Sibling editions of the same album (Dutch CD + anniversary ALAC + a
  hi-res FLAC in another folder) all attached by recording MBID, so
  Oblivion on Bad Blood listed HIGH and MAX in one stereo library. The
  tracklist now keeps the displayed edition's own file, or the single
  best stereo fallback plus spatial.

## [2.9.3] - 2026-08-20

Artist, album, and library pages no longer rank every library album
against millions of acquisition-plan tracks before drawing a card.

### Fixed
- **Artist album cards and the library list scoped their library-state
  CTE to the page.** Both queries materialized every `LibraryAlbums` row
  (~14k) and ran a correlated `AcquisitionPlanTracks` headline-quality
  scan (~3.3M rows) before throwing most of that work away. Ranking now
  starts from the artist's release groups or the 50-row page, and quality
  is computed only on those outer rows.
- **Library list fallback no longer depends on
  `ArtistReleaseGroupCuration`.** A refresh can empty that overlay while
  `AlbumLibraryIndex` is invalidated, which made `/album?limit=50` return
  zero albums. The unindexed path pages from `LibraryAlbums` in enabled
  libraries, matching the index.
- **Artist-page top tracks no longer 500 when SQLite is busy.** Rebuilding
  `ArtistTopTracks` on the request path raced with `RefreshArtist` writes.
  A locked rebuild now returns the page with an empty/stale track list.
- **Artist page sections load in parallel after identity.** Tracks and
  videos no longer wait for the albums section.

## [2.9.2] - 2026-08-20

Queue history and video pages stay on canonical recording ids, and Apple
video downloads no longer store a TIDAL URL.

### Fixed
- **Completed video history opens the video page.** History rows were
  linking `/video/{providerId}` because `media_id` was never written.
  Enqueue now stores `canonicalRecordingId`; existing Apple/TIDAL jobs
  recover it from the accepted `ProviderVideoMatches` row. The UI never
  falls back to a provider resource id.
- **GET `/video/:id` resolves a unique accepted provider video id.** Old
  history links still work when every accepted match agrees; ambiguous
  ids fail closed.
- **Apple Music video queue URLs are Apple URLs.** `POST /v1/queue`
  was calling `buildStreamingMediaUrl` without the provider, so Apple
  jobs stored `https://tidal.com/browse/video/...`.
- **File location names the track the file already sits beside.** Auto
  inline placement can use edition co-membership; the menu still listed
  only exact recording relations, so it showed "Beside track" with no
  destination. The current inline track is always included.

## [2.9.1] - 2026-08-20

Rescan Folders is one command, artwork stays on the release group, and
import tagging waits for catalog genres.

### Fixed
- **Artwork identity is the release group.** A hybrid/composite plan may
  download from contributing singles; those sources never own the cover.
  `resolveAlbumArtwork` keys on `Albums.mbid`.
- **Album genres come from MusicBrainz tags, not only official genre
  entities.** Local-MB `l_genre_release_group` is sparse; folksonomy
  `release_group_tag` is what Servarr/Lidarr expose. Import also hydrates
  any dest album whose genres are still empty before tagging, so the
  downloader's leftover single genre is not left on the file.

### Changed
- **One Rescan Folders command.** The duplicate manual registry entry is
  gone. Scheduled and library-wide scans use Lidarr `Known` (new files +
  size/mtime). A metadata-changed artist refresh uses `Matched` (also
  rematch unmatched existing files). Per-artist scans no longer block or
  reset the daily root-scan clock.

## [2.9.0] - 2026-08-20

Manual video placement, tag sync after metadata refresh, and an Apple
wrapper that keeps its login when Discogenius restarts.

### Added
- **File location on the video page.** Pick Video library, or place the
  file beside an exact related audio track. The choice is stamped
  `placement_selection_mode = manual` so curation will not move it.
  Unselected `inline_only` losers can be kept in the library by hand.
  Album associated-video cards show Inline vs Video library.
- **Write audio tags: "New files, and after metadata refresh".** When
  catalog columns change, MatchArtistProviders queues RetagArtist. Manual
  import of existing files is still left alone (same as "New downloads
  only").

### Changed
- **Apple Music wrapper has its own network.** It no longer shares
  Discogenius' namespace. Recreating the API container no longer kills
  the wrapper login; recreate `apple-music-wrapper` only when that
  session is dead. Docker jobs talk to `apple-music-wrapper:10020`.
- Worker SQLite busy retries 8 → 16. RefreshArtist yields after catalog
  sync, biography, and release-group hydrate so a heavy refresh does not
  sit on the event loop until the lease dies.

## [2.8.1] - 2026-08-20

Wait-queue follow-through, catalog-first filing, and a few event-loop stalls
left after 2.8.0.

### Fixed
- **History Retry re-queues a download.** Queue history is still a command id.
  Retry was looking that id up in `DownloadQueue` and 404ing once
  `finishClaimed` had dropped the wait row. Retry now accepts a wait-row id
  or a command id and, when the wait row is gone, enqueues a new one from
  the failed payload.
- **Stray queued `Download*` commands no longer age `/health`.** Waiting work
  lives in `DownloadQueue`. Queued download commands with no wait-row claim
  are dropped on open. A claim that never started (pause between claim and
  the download slot) is returned to the wait list and the unused command is
  deleted.
- **Failed-download SSE keeps the wait-row id.** Completion already captured
  it before deleting the row; fail did not.
- **Queue rows show the provider mark.** The wait payload already stored
  `tidal` / `apple-music`; the contract only exposed the resource id, so
  `ProviderMark` had nothing to key on.
- **Library album cards look up download progress by provider resource id**,
  matching the Artist page. They were using the canonical catalogue id.
- **Album pages refresh when files land.** Artist pages already listened for
  `file.added` / `file.deleted` / `file.upgraded`; album pages did not.
- **Lock does not disable Monitor.** The lock blocks automation, not the
  user. Album cards, library cards, and `MediaCard` no longer hide or disable
  the eye control on a locked album.
- **Organizer no longer picks an edition with `ORDER BY confidence LIMIT 1`.**
  A provider release can match several canonical editions; job context wins,
  otherwise every accepted match must agree on the release group. File names
  come from the catalog, not `ProviderItems.title`.
- **Retag prefers catalog title, date, ISRC and credits.** Provider values
  remain only where the catalog has no value (ISRC), or not at all (title,
  date, credits).
- **Rename apply reuses the path cache** and scopes sidecar replication to
  the artist just renamed, instead of walking every `TrackFiles` row.
- **Check Upgrades no longer JSON-scans `commands` payload** for cooldown.
  It looks at `DownloadQueue` and `commands.ref_id`.
- **Scan matching no longer uses `OR EXISTS` per unknown file.**
- **`is_video` predicates use `= 0` / `= 1`** so the index applies.
- **Video Monitor no longer writes `selection_mode = 'manual'` for a bare
  monitor click.** Curation will not overwrite a `placement_selection_mode =
  'manual'` row, so a future placement picker can stick.
- **Apple `Decrypt failed` is treated as a wrapper-session error**, with
  the recreate hint. The wrapper sidecar now waits for Discogenius to be
  healthy before attaching to its network namespace.

### Changed
- Housekeeping no longer claims to "optimize the database". VACUUM still
  belongs to CompactDatabase.
- Apply Curation yields to the event loop after each artist.

## [2.8.0] - 2026-08-20

Clean-start schema 42. There is no migration from 41: `initDatabase()` refuses
any other `user_version` and creates a fresh database.

### Changed
- **Download queue is a wait list, not a command pile.** Waiting albums/videos
  live in `DownloadQueue` (skinny rows with qBittorrent-style `queue_order`).
  Only an in-flight download becomes a `Download*` command, so Download Missing
  can queue the whole wanted set without locking SQLite. The Queue page shows
  active downloads first, then every waiting item, and reorder/cancel use the
  wait-row id. Existing schema-43 catalogs keep their data; leftover queued
  download commands are wiped once on open. There is no Wanted page: monitored
  acquisition plans *are* wanted, and Download Missing puts them in this queue.
- **Import retag and lyrics use the file row the organizer produced.** A
  fallback can stamp a different provider than the command that queued the
  job; looking the file up by provider id plus the command's provider then
  skipped tagging entirely, leaving downloader tags on the library copy.
  Lyrics no longer treat an unsynced downloader sidecar as the last word —
  timed catalogue lyrics replace it, and the leftover unsynced `.txt` is
  removed so players cannot keep serving the dump. Prepared import quality
  is applied by `TrackFiles.id` even when a fallback stamped a different
  provider than the command. Track monitor-and-download and quality upgrades
  enqueue wait rows instead of jumping the wait list as commands. Completion
  SSE keeps the wait-row id after the claim is dropped. Import caches dest
  album MediaCover and rewrites `cover.jpg` before tag write so leftover
  Apple/tiddl artwork cannot stay on the library copy.
- **A monitoring row means monitored, at every level.** `LibraryAlbums.monitored`
  and `Recordings.monitored` / `monitored_lock` are gone; `LibraryAlbums`,
  `LibraryEditions` and the new `LibraryVideos` all say the same thing the same
  way — the row exists, or the thing is not monitored. Rows with `monitored = 0`
  were previously written just to hold an album lock for an album nobody
  monitored, and readers had to remember to filter on the column.
- **Album commands name their library.** They fanned out over every enabled
  library, so monitoring an album in Stereo monitored it in Spatial and in the
  Video Library. Every command now takes one library or an explicit
  `allLibraries`, which means every *audio* library; a library is an audio
  library unless its quality profile accepts `video`.
- **The album lock protects against automation, not against you.** Locked albums
  used to reject every edition and plan change with 409. Curation and replanning
  still honour the lock; the user may change editions, representative and plan
  while locked, and none of it clears the lock. It disappears with the row when
  the last monitored edition goes.
- **Planning decides the outcome before it picks sources.** The optimizer
  enumerated source subsets up to fifteen and fell back to "each alone, or all
  together" beyond that — so a sixteenth, irrelevant offer turned a coherent
  four-source composite into a fifteen-source one delivering identical audio.
  The best per-track result is chosen first and the fewest sources are fitted to
  it (~8ms where the old path took ~340ms). Every non-dominated single-source
  offer is now kept, so the album page can offer real alternatives.
- **Videos are selected by a Video Library, and remember where they go.**
  `LibraryVideos` separates the videos we know about from the ones a library
  chose, and records the single physical placement of each — so one video can
  appear on several album pages without being downloaded more than once. A
  partial unique index makes two occupants of the same Plex slot beside one
  track unrepresentable.
- **A video appears on every album it belongs on.** The album strip used to ask
  which single album would host the *file* and drop the video from every other
  page, so an official video for a song on the album, the deluxe, the single and
  a compilation showed up on one of the four. Association (derived, many-to-many)
  and placement (one persisted destination) are now separate questions with
  separate answers, and placement is reported alongside each association rather
  than filtering it.
- **Inline slots have winners.** Plex gives a track one regular-video extra and
  one lyrics extra; official, live and visualizer cuts of one song compete for
  the first. Curation ranks them — exact recording relation, then direct
  canonical membership, then release context, then evidence — and the winner is
  placed inline while the rest stay separated. `inline_only` selects only the
  winners and leaves the losers as visible candidates.
- **One resolver answers where a video's file goes.** Download, import
  finalisation, the organizer, expected-path, rename and the layout gate each
  derived it independently with their own ranking, which is how one file ended
  up in two places. They now read the decision curation stored.
- **Plex suffixes follow the role, not the type.** Inline, a live cut occupying
  a track's regular-video slot is `-video`; separated, the same file is `-live`.

### Fixed
- **`/health` 503 is for a dead process.** A paused download queue, a large WAL,
  low disk, or an aging command is 200 degraded. Docker will not restart the
  container because the operator paused downloads.
- **Locking an unmonitored album is 409.** The padlock used to report success
  when no `LibraryAlbums` row existed to write.
- **Housekeeping no longer VACUUMs.** CompactDatabase is the exclusive weekly
  compact, so prune and catalog work can overlap a housekeeping pass.
- **Manual edition choices are overruled only when coverage is genuinely lost.**
  A manual choice used to survive curation unconditionally, silently dropping
  the recordings the declined edition carried. It now stands while those
  recordings are reachable elsewhere in the artist's discography — curation goes
  and monitors those instead — and gives way only when the declined edition is
  the only place they exist. Locked albums are exempt, and automation may no
  longer add editions to one either. Overruling writes
  `curation_override_unreachable_recordings` onto the rows.
- **Track-list tabs are drawn.** The decision existed and rode on the
  availability payload; the album page had no way to fetch a second edition's
  tracks. `GET /v1/album/:albumId/editions/:editionId/tracks` returns the
  complete canonical list for one edition, never trimmed to provider coverage.
- **Shared album extras survived a scoped deletion on Windows.** Folder-extra
  ownership built a forward-slash `LIKE` prefix and matched it against paths
  stored with the platform separator, so on Windows it matched nothing: a shared
  `cover.jpg` looked unowned and was removed while another library still needed
  it. Both sides are normalised at one boundary now.
- **`yarn ci` no longer reports green over real failures.** When Node's test
  runner hit its clone-serialisation flake, the harness re-ran the flaked file
  and exited with *that* run's status, discarding every genuine assertion
  failure elsewhere in the suite.

## [2.7.5] - 2026-07-27

### Changed
- **Conservative Lidarr naming alignment**: Removed non-standard `FullTitle` (`{Album FullTitle}`, `{Track FullTitle}`, `{Video FullTitle}`) and `Version` (`{Album Version}`, `{Track Version}`, `{Video Version}`) naming tokens from configuration presets, naming templates, and UI components. Naming paths now conservatively use `{Album Title}` and `{Track Title}` without appending release version labels.
- **Universal artwork identity (A1)**: Standardized media cover ownership on `release_group_mbid`. During hybrid album downloads or library reconciliation, contributing singles and supplemental sources no longer overwrite the canonical release group artwork unless an image is explicitly selected as a manual override (`isManualOverrideImage`). Enforces strict preference ordering: explicit manual override → configured preferred source → eligible fallback source → no artwork.
- **UI display cleanup**: Removed version string concatenation from track list items, download queue action notifications, and manual import assignment dropdowns.

## [2.7.4] - 2026-07-25

### Fixed
- **Missing `cover.jpg` sidecars now regenerate on a scan**: the backfill was silently skipping albums — it resolved each album's *expected* folder (from the naming template) and bailed when that path didn't exist on disk, and even when it ran it re-fetched the cover from the streaming provider (which can fail silently). It now writes into the album's *actual* on-disk folder and sources the image from the same canonical cover already in the mediacover cache that the UI and tag embedder use (falling back to a provider fetch only when nothing is cached). Verified live: a scan regenerates `cover.jpg` at 500×500, matching the embedded/UI cover.

### Changed
- **One shared numbered-tracklist formatter**: the "1" / "2-1" (disc-track) display is now defined once (`utils/trackPosition`, mirroring Lidarr's medium-aware numbering) and reused by the download queue and the manual-import track dropdown, with consistent album-wide multi-volume detection.

## [2.7.3] - 2026-07-25

### Performance
- **Rename preview ~2× faster**: the preview's cost was a per-row N+1 in `computeExpectedPath` (query 48ms, per-row path computation 2.3s). It now uses a per-call read cache so the shared artist row + album metadata resolve once per batch instead of once per row (Lidarr's "load once, reuse"), and skips the release-group re-lookup when a row already carries its own. Bastille rename preview ~2.3s → ~1.3s; identical output. (Retag preview is still disk-read bound — a separate follow-up.)

### Fixed
- **Manual-import multi-disc track label**: the assignment dropdown showed `2-201` (the encoded `medium×100+position`) for disc 2 track 1 — it now shows the raw per-disc number, `2-1`.

## [2.7.2] - 2026-07-25

### Fixed
- **Temporary-file cleanup actually cleans now**: the `Cleanup Temporary Files` task was a no-op that only reported success. It now removes orphaned `/downloads/job_*` folders and aged `discogenius-*` scratch directories from the OS temp folder, and the same temp housekeeping runs on the recurring Housekeeping pass (Lidarr-style).

### Changed
- **Activity log copy**: pending items read `… · #N in queue` with a lighter `·` separator instead of the verbose `… | Queue #N` pipes.

## [2.7.1] - 2026-07-24

### Fixed
- **Manual import is now catalog-only and actually works**: the previous "catalog" path queried a non-existent `ReleaseGroups` table (the real release-group table is `Albums`), so every catalog query threw and silently fell back to streaming-provider search — producing wrong-album candidates keyed by numeric provider ids, broken cover art, empty track dropdowns, dead auto-mapping, and imports that reported success while doing nothing. Identification, candidate discovery and import now run purely off the local catalog (MusicBrainz), a new `candidate-service.ts` mirrors Lidarr's `CandidateService`, and the import returns a truthful imported/duplicate/skipped summary.
- **Manual import UI**: candidate covers render again (candidate map was fetched but never passed to the rows); the #1-guess opens the mapping modal pre-populated, and cross-medium (multi-disc) track numbering matches Lidarr's absolute-track-number scoring.
- **Embedded cover art matches the UI**: the tag writer now embeds the album's canonical cover from the media-cover cache (the same image the UI shows) instead of a hybrid-matched track's provider-edition cover. Embeds are capped at 1200px, a wrong-but-larger embedded cover is now overruled (no downgrade guard), and no artwork is downloaded at tag-write time.
- **Monitoring cycle downloads monitored albums**: the cycle no longer stops when no artist is due for a metadata refresh — it still runs the terminal download pass. Monitored albums owned by unmonitored *credited* artists (features/remixes) are now downloadable (slot-level monitoring is the authority).
- **Credited artists are scanned in one level deep**: refreshing a monitored artist now enqueues a metadata refresh for its first-degree credited artists so they get a picture, their MusicBrainz discography, and provider matching (bounded — credited artists do not recurse into a second degree).

### Added
- **Retag progress counter**: RetagFiles / RetagArtist now report `writing file x/y`.

## [2.7.0] - 2026-07-24

### Added
- **Lidarr-Style Release Version / Edition Selector**: Added release edition switching to `ManualImportModal` allowing selection between standard and multi-disc Deluxe editions.
- **Multi-Disc / Multi-Volume Track Matching**: Added multi-volume track position support (`medium_position * 100 + position`) and volume labels (`[CD 2] 1. Good Grief`) so multi-disc files auto-map with 100% confidence.

### Fixed
- **Unmapped Candidate Cover Art**: Fixed candidate cover generation to emit valid 250px local proxy URLs (`/api/v1/media-cover/Albums/:mbid/cover-250.jpg`) with fallback SVG vinyl placeholders.
- **SQLite Parameter Count Fix**: Fixed SQLite parameter binding error in `GET /provider/:providerId/albums/:albumId/tracks` when `requestedReleaseMbid` is omitted.
- **Artist Parameter in Search Query**: Added support for optional `artist` query parameter (`req.query.artist`) in `api/src/routes/search.ts` and `api.search` to refine album lookup.

## [2.6.12] - 2026-07-24

### Fixed
- **Deleted files now clear "downloaded" status immediately**: When a folder scan removes a `TrackFiles` record because the file is gone from disk, it now invalidates the album, release-group, and artist download-status caches. The orphan cleanup previously selected `NULL AS album_id`, so `updateAlbumDownloadStatus` never fired; canonical-linked (provider-free) rows also had a null `provider_id` and got no invalidation at all, leaving an emptied album showing as "downloaded" until an incidental cache expiry. Cleanup now resolves the affected release group from `canonical_release_group_mbid` (present on every canonically-linked row) and invalidates album + RG + artist status off it; provider-only rows continue to invalidate via `provider_id`.
- **Rescan reports what it reconciled**: "Rescan Folders" now completes with a file-table delta summary (`N removed, N added, N updated`, or "up to date, no file changes") for both per-artist and library-wide scans, instead of leaving a generic "updating artist statistics" line. Reconciliation already ran synchronously inside the command, so "Completed" already meant the DB was reconciled — this makes that legible.

## [2.6.11] - 2026-07-23

### Fixed
- **Catalog-direct file linking (Lidarr-style)**: A downloaded file now counts as *downloaded* whenever its embedded MusicBrainz IDs resolve to a catalog track — no live provider offer required. Library scan now reads the embedded release-track MBID (`musicbrainz_trackid` → `Tracks.mbid` → `canonical_track_mbid`), resolves it directly against the catalog (re-anchoring onto the slot-selected release so linkage matches how download status is scoped), and links the `TrackFiles` row's canonical MBIDs accordingly. This fixes imported albums where files were on disk but showed as not downloaded (e.g. *iTunes Festival: London 2013* — 5 imported, 1 counted).
- **Self-heal existing mislinked files**: A folder rescan now back-fills canonical catalog MBIDs onto already-tracked rows that have none, reading each file's embedded MB tags. Previously such rows were skipped on rescan and stayed "not downloaded" until a re-download. Bounded to broken rows, so it is a no-op for a healthy library.
- **Broken embedded-MBID fast path**: The scan's fast path selected `TrackFiles.album_id`, a column removed in the schema-split migration, so the query threw and Discogenius-tagged files were left unmapped. It now keys on `canonical_release_group_mbid`.
- **Retag query threw on a missing column**: The artist-genre fallback join referenced `artist.artist_metadata_id`, which the `Artists` table does not have, so the entire tag-context query failed and retag silently applied no canonical tags after import. Join by `am.mbid = artist.mbid` instead, restoring genre/date/media-format/release-type tagging.
- **Audio album tracklists exclude video tracks**: Video recordings are pruned from audio release-group tracklists (matching Lidarr), and folder rescans resolve album affinity from embedded tags and folder names so every audio file in an album folder links to its track.
- **UI consistency**: Video imports respect the music-video monitoring setting, status columns and the green filled-checkmark icon are consistent across the album/track/video tabs, and the album list view no longer overlaps the cover with the title.

## [2.6.10] - 2026-07-23

### Fixed
- **Embedded Cover Art Proxy Sizing**: Audio file tag embedding now uses ~500px cover art proxies (`cover-500.jpg`, ~50 KiB) instead of embedding multi-megabyte master origin images (`cover.jpg`, ~5.9 MiB) into every individual track file. This saves ~80 MB per album in audio file binary bloat, speeds up tag reading, and matches Lidarr/Plex embedded image standards. Master origin covers (`cover.jpg`) remain 100% full-resolution for folder sidecars.
- **Plex Release Type Tagging**: Formatted `release_type` (`MusicBrainz Album Type` / `RELEASETYPE`) tags so secondary release types (e.g. `live`, `compilation`, `soundtrack`, `remix`) set the primary type to `album` (e.g. `album; live`), ensuring Plex categorizes live releases under Live Albums while preserving MusicBrainz metadata. Written with both `RELEASETYPE` and `MUSICBRAINZ_ALBUMTYPE` fields for Vorbis/FLAC comments.
- **Original Release Date & Media Format Tagging**: Added `original_date` (`ORIGINALDATE` / `TDOR` / `TXXX:Original Release Date` / `WM/OriginalReleaseTime`) and `media_format` (`MEDIA` / `TMED` / `WM/Media`) tagging across all audio formats.
- **Genre Fallback Tagging**: Added fallback from `Albums.genres` to `ArtistMetadata.genres`, ensuring tracks inherit artist genres when album genres are not explicitly specified.

## [2.6.9] - 2026-07-23

### Fixed
- **SoundCloud DRM Filtering & Match Rejection**: Official SoundCloud release searches that yield DRM-encrypted tracks (such as track `26282908`) now evaluate downloadable coverage and fall back to wide playlist searches for downloadable, non-DRM fan sets (e.g. `emmatad` releases with progressive streams). If no DRM-free alternative exists, the DRM-only offer is rejected so Discogenius does not register an undownloadable match.
- **Lidarr-Style Full-Resolution Media Cover Storage**: Full-resolution origin cover images are now stored locally in the `MediaCover` folder alongside 500/250 proxies for both albums and artists (Lidarr-style), ensuring embedded artwork and sidecars can read origin files directly without fragile import-time re-fetches.
- **Artwork Preference Toggle Refresh**: Toggling `artwork_preference` in Settings ("canonical" ↔ "provider") now triggers a background cover refresh across all stored albums and artists to re-resolve artwork according to the new preference and regenerate proxies.
- **Incomplete Album Track Downloading**: Hardened catalog album acquisition so incomplete albums (`presentCount > 0`) download missing tracks via `trackOffers` mode, using fallback ProviderItems track/recording lookups when child items are unlinked.

## [2.6.8] - 2026-07-23

### Fixed
- Apple Music decryption wrapper no longer strands first-time login at "Login
  request sent to the decryption wrapper...". The supervisor script is now
  provisioned into the shared `wrapper-rootfs/data` volume (a directory mount)
  and the sidecar's compose entrypoint is a static bootstrap that waits for the
  script and then execs it. This removes the Docker "bind-mount a not-yet-created
  file" trap — where the host `wrapper-entrypoint.sh` didn't exist when the
  sidecar started (`depends_on` only waits for Discogenius to *start*), so Docker
  created an empty directory in its place and the wrapper never consumed the
  login trigger. Fresh deploys now self-heal with no manual container recreate.
  The stale pre-2.6.8 entrypoint artifact is cleaned up automatically.
  **Action required:** update the `apple-music-wrapper` service block in your
  compose to the new form (new `entrypoint`, and drop the
  `wrapper-entrypoint.sh:/app/wrapper-entrypoint.sh` volume) — see
  `docker-compose.example.yml`.

## [2.6.7] - 2026-07-23

### Fixed
- Music-video ↔ audio live/studio matching: one shared
  `live-performance-markers` helper (TS + SQL) for `live` / `performance` /
  `unplugged` (incl. MTV Unplugged). Live-marked videos no longer associate to
  studio-only album/track titles; main OMVs skip live-album-only session audio
  without Bastille TV-show deny lists. Duration gates unchanged — the live
  mismatch still wins when durations are close.
- Global search paints local FTS hits before remote catalog discovery (Lidarr-
  style), slims track/video enrichment SQL (indexed COALESCE lookups, no
  album-offer join for autocomplete), and uses `COLLATE NOCASE` artist dedupe
  instead of `lower()` scans.
- Rename/retag preview no longer writes `expected_path` on every GET; conflict
  probes use cached statements + page-local occupancy maps; runtime indexes
  cover `expected_path` / `(provider_id, file_type, library_slot)`. Lyric same-
  stem collisions show as selectable duplicates (“Apply keeps destination and
  removes this file”) instead of opaque Conflicts; hard conflicts explain
  destination collisions. Retag preview skips external lyrics network fetches.
- MusicBrainz video titles stay bare when venue-live provider titles attach
  (`Live at …` stays on `ProviderItems`); rename no longer rewrites imported
  bare stems with marketing parentheticals.
- Hybrid album `trackOffers` import re-reads resolved tip ids from the live
  queue payload after per-track fallback (fixes organizer “Could not match
  downloaded album files”). Private YouTube / SoundCloud DRM classified as
  permanent; SoundCloud all-DRM album errors no longer fall through to yt-dlp;
  Streamrip exit-1 includes stdout+stderr (not opaque “unknown error”).
- Library scan rematches Discogenius-organized audio that lacks an embedded
  provider id: tag title/duration (and MBID/ISRC when present) against sibling
  album provider offers so missing album tracks become TrackFiles instead of
  Unmapped Files. Rename leftovers that already have a TrackFile for the same
  offer are classified as duplicates rather than “no matching provider item”.
  Same-folder unmapped duplicates prefer the sibling already owning the
  recording over alternate editions.
- Unmapped Files table: column resize no longer treats responsive hide
  breakpoints (700–1100px) as resize floors, so Identified cannot explode to
  most of the row; Properties auto-sizes to fit quality strings like
  `24-BIT 44.1KHZ FLAC`.
- Music-video album ranking prefers studio Album/EP/Single over compilations
  and live sets (larger compilations no longer beat a smaller studio album).
  Album associated-video strips only list videos whose preferred association
  is that release group, so studio OMVs that also appear as DVD tracks on a
  live compilation (e.g. Amy Winehouse “Back to Black” on *At the BBC*) stay
  off the live album strip. Main OMVs no longer follow live-marked or
  live-album-only session audio for Appears On / inline placement.
- Album page load no longer re-syncs MusicBrainz release groups or live-fetches
  provider tracklists / editorial text on every navigation. Detail GETs are
  DB-first (Lidarr/Jellyfin pattern); provider track offers come from
  `ProviderItems` with live `getAlbumTracks` only as a fallback. Release
  availability loads as a deferred secondary query so the header + tracklist
  can paint without waiting on the switcher payload.
- Loading skeletons re-aligned to live layouts: album/artist art sizes and
  header title-block rhythm, media-card chrome, queue/activity row padding,
  and a 16:9 video-detail skeleton (replacing the centered spinner). Unused
  `artistSearch` card skeleton removed. Album full-page skeleton stays
  header+tracks only so it matches deferred release-availability paint.

### Docs
- Video matching vs Lidarr/Jellyfin notes and YouTube semi-official source
  guidance (`docs/VIDEO_MATCHING_VS_LIDARR_JELLYFIN.md`,
  `docs/YOUTUBE_SEMI_OFFICIAL_SOURCES.md`).

## [2.6.6] - 2026-07-23

### Fixed
- Horizontal carousel scroll restore on artist singles/videos and album
  associated-video strips after Back navigation (browser-verified on Bastille).
- Video→audio heal keeps explicit provider `related_track` and ATV↔OMV
  counterpart links instead of dropping them when studio-album membership is
  not yet hydrated.

### Changed
- Video offer codec defaults (provider×tier, corrected after rejecting
  `d0893da`): YouTube/YTM HD+ assumed AV1; YouTube SD unset (thin sample);
  Apple Music QHD+/UHD assumed HEVC and FHD/below h.264; TIDAL h.264.
  Re-audit excluded YT-fallback-as-Apple TrackFiles (AV1/VP9 or Opus audio on
  apple-music rows); ffprobe confirmed real Apple 4K is HEVC.
- Video associations prefer studio-audio MusicBrainz links and heal live
  offer merges that previously left canonical videos without provider offers
  (e.g. videos 2/7/9/20/2170).
- SoundCloud matching prefers downloadable (progressive/plain-HLS) playlist
  coverage over DRM/SNIP shells: mixtape secondary search ranks by downloadable
  track count, then fewer DRM tracks in the covering set. DRM-only SoundCloud
  catalog offers are rejected (`unavailable`) so they cannot alone fill a slot
  or drive monitoring when `require_provider_availability` is on. Track search
  drops DRM/SNIP/phantom-HLS when `policy` + `media.transcodings` are present.
  Auth status notes that Go+ does not unlock major-label downloads for
  Discogenius.

### Docs
- Partial video-stream / Chromaprint grouping feasibility deferred
  (`docs/VIDEO_CONTENT_MATCHING_FEASIBILITY.md`); reject refresh-time sampling.

## [2.6.5] - 2026-07-23

### Added
- SoundCloud plain-HLS preview: `getPlaybackInfo` returns HLS when progressive
  is unavailable; playback rewrites the playlist through a signed segment proxy
  so hls.js can play past CDN CORS (encrypted HLS remains unplayable).
- SoundCloud native plain-HLS download via ffmpeg when progressive resolve fails
  but unencrypted HLS resolves.

### Changed
- SoundCloud album jobs skip DRM/SNIP (and other account-terminal) tracks,
  download the playable remainder, emit per-track `skipped` status, and finish
  with `completedWithWarning` — no whole-set abort, no Widevine decrypt, no
  analog-hole capture (see `docs/PROVIDER_DOWNLOADER_DECISION.md`).
- Video associations honor MusicBrainz `music_video_for` as well as
  `provider_video_for`; Appears On / inline placement prefer the largest
  monitored stereo release group.
- `(Moving artwork)` titles classify as Visualizer; `MTV Unplugged` titles
  classify as Live (Visualizer stays separate from Official Audio).
- Video offer codec defaults: YouTube/YouTube Music assumed AV1 at all
  resolutions (TrackFiles evidence), not VP9 below UHD.
- Horizontal carousel scroll restore keys by stable `storageKey` only (not
  React Router `location.key`), saves on unmount, and waits for scrollable
  content before restoring.
- Lyric rename expected paths prefer the exact provider-id TrackFile (Lidarr-
  style stem follow); duplicate `.lrc` rows that collide on the same stem are
  deduped instead of permanent Rename Conflicts.

### Fixed
- SoundCloud preview no longer returns null for plain-HLS-only tracks.

## [2.6.4] - 2026-07-23

### Added
- Video offer ranking: same-resolution codec preference
  (AV1 > VP9 > HEVC > h.264), so FHD Apple Music (HEVC) beats FHD TIDAL
  (h.264) regardless of provider priority order.
- Horizontal carousel scroll restore on artist and album video strips when
  navigating back from a video detail page.
- Housekeeping: prune orphaned `/downloads/**/job_*` folders and re-tag video
  quality from stored width/height (fixes ultrawide Apple Music “UHD” files
  that were mislabeled FHD).

### Changed
- Cover art GET path is Lidarr-style static serve with long-lived cache headers;
  missing files still warm on demand, but existing bytes are never blocked on
  preference re-checks.
- Queue progress is transparent: granular percent when the downloader reports
  it, file x/y when that is all we have, and an indeterminate bar when there is
  no file-level progress (no more fake Apple Music ~35% ramp).
- Artist video cards show release year only (not artist name); album associated
  videos show disc/track number only (not track title).
- README trimmed toward a Lidarr/Jellyfin-style overview.

### Fixed
- Artist page video provider badges: API now returns `provider` / `provider_id`
  for ranked video offers.
- Apple Music video quality: probe preview HLS before trusting catalog `has4K`,
  prefer on-disk probed quality in offer badges, and classify ultrawide masters
  (e.g. 3832×1592) as UHD via the longer edge.
- SoundCloud: do not fall through to yt-dlp for SNIP/DRM-only tracks (clear
  error instead); playlist downloads continue to use the api-host URL.

## [2.6.3] - 2026-07-23

### Added
- Settings: a dedicated **Music Videos** category that consolidates the video
  download toggle, maximum resolution, music-video type filters, and folder
  layout that were previously scattered across Quality, Curation, and Media
  Management.
- Settings: grouped, reordered navigation (Connections / Music & Video / Library
  / Application) on desktop and a grouped dropdown on mobile. Catalog is renamed
  Metadata Source and Quality is split into Audio + Music Videos.
- Provider + quality badge on music-video cards (album "Associated videos" and
  the artist page), matching album cards.
- Settings Curation: Official Audio music-video type filter
  (`include_video_official_audio`, default on) — catalog `audio` variant
  ("(Official Audio)" / "(Audio)") is no longer folded into Official.
- Video offer quality backfill: RefreshArtist probes youtube-music video offers
  ingested from MusicBrainz streaming-URL relations (previously stored with no
  resolution tag) through the provider `getVideo` height probe.

### Changed
- Album "Associated videos" now honors the monitored state and music-video type
  filters — a video whose type is turned off (e.g. lyric videos) no longer shows
  — while videos already downloaded to disk stay visible.
- Download queue reorder is optimistic: moving a queued item updates its position
  immediately (instead of only after a manual reload) and reconciles with the
  server list.

### Fixed
- YouTube-only video thumbnails: fall back to `sddefault` / `hqdefault` when the
  `hq720` still 404s on YouTube's CDN, so youtube-only music videos reliably
  render a poster/thumbnail instead of a blank frame.
- SoundCloud album/playlist download: use the api-host playlist URL
  (`api.soundcloud.com/playlists/<id>`) that yt-dlp can resolve — fixes 404s on
  sets whose tracks preview fine in the browser.
- Organizer file matching after a cross-provider download fallback: the import
  now scopes to the provider that actually produced the files (e.g. YouTube
  Music) instead of the failed primary (e.g. Deezer), so downloaded album files
  match their tracks instead of failing with "Could not match downloaded album
  files".
- SoundCloud mixtape playlist matching: accept near-complete tracklist coverage
  (≥85%), strip `Artist - Title` fan-upload prefixes, and rank out empty official
  album stubs so unofficial sets (e.g. Other People’s Heartache) can match.
- Cover prefetch: RefreshArtist / MatchArtistProviders warm missing artist,
  album, and video bytes into `config/media-cover` based on on-disk cache
  (not `cover_image_id`); page `/media-cover` routes remain a cold fallback.

## [2.6.2] - 2026-07-22

### Added
- Queue history filters: outcome (Completed / Warning / Failed) and library kind
  (Stereo / Spatial / Video), server-side on the paginated history feed.
- Settings Curation: Visualizer music-video type filter
  (`include_video_visualizer`, default on) — separate from Official.
- MusicBrainz free-streaming / streaming URL relations ingested as
  `youtube-music` offers on video refresh (so catalog videos with an MB YouTube
  link get a downloadable offer).

### Changed
- Video thumbnails: store full-aspect origin; cards use a 250px aspect-preserving
  proxy; album/artist cover art still uses 500 + 250 proxies. Video cards are
  16:9 with `object-fit: cover` (taller thumbs crop top/bottom; card width
  unchanged).
- Cover identity: list and detail share one `/media-cover/.../cover.jpg` URL plus
  `?lastWrite=` / `?source=` so proxy vs origin no longer drift across pages.
- Album Associated videos honor the artist page list/grid (carousel) preference.
- Settings: naming template inputs stretch full width; path/layout controls stack
  on mobile for breathing room.
- TIDAL video quality offers: probe stream height instead of trusting catalog
  `MP4_1080P`; Apple no longer invents FHD; YouTube downloads respect Settings
  max resolution.

### Fixed
- Cross-provider live video merge: named venue twins (e.g. Other Voices) attach
  onto the MusicBrainz row instead of minting duplicates and double-downloading.
- Upgrader is provider-aware: no longer queues Apple (or other) album IDs as
  TIDAL downloads (Grace Note–style 404s).
- Artist/album mobile action bars: AppTooltip blocked Fluent Overflow measure
  refs — More overflow menu restored on narrow viewports.

## [2.6.1] - 2026-07-22

### Changed
- Settings: Official / Lyric / Live music-video type filters live under
  Curation (with release-type filters); Music videos settings keep download
  enable + resolution only.
- Settings: Video Folder Layout help moved into a compact tooltip instead of a
  multi-paragraph description under the control.

### Fixed
- Album matching: title-only provider shells with an empty/unknown tracklist
  (common SoundCloud album stubs) are no longer promoted to verified or
  selected into a tracklisted stereo slot — no more “matched” offers without
  per-track tips or previews.
- Slot selection: incomplete pure cross-release-group partials cannot steal a
  slot when every tip comes from an album matched to a different RG (e.g. Bad
  Blood X tips on Other People’s Heartache, Pt. 2).
- SoundCloud mixtape wide search is no longer blocked by empty official album
  stubs on the same release group; stored-offer rematch clears stale provider
  selections that no longer win.
- SoundCloud preview: allow SNIP progressive streams for browser preview and
  skip dead legacy media endpoints (post-2025 MP3 HLS 404s) when resolving.
- Scroll restoration: POP back-nav retries longer (4s growth budget +
  ResizeObserver) so artist pages restore scroll after slow hydrate.

## [2.6.0] - 2026-07-22

### Added
- SoundCloud experimental provider: api-v2 catalog matching, oauth token paste
  auth, native progressive download with yt-dlp fallback, liked-tracks + playlist
  import sources, and mixtape/dj-mix/demo (and primary Other) playlist/set wide
  search with tracklist-coverage matching (`probable` /
  `playlist-tracklist-coverage`; supersets OK). Official Album/EP/Single stay
  album-search-only.
- Local file quality tooltips (`localQualityTooltip`) plus `video_codec` /
  `width` / `height` columns on TrackFiles (schema-39 CREATE baseline only).
- Scroll restoration for catalog navigation (`ScrollRestoration`).
- Settings Catalog section reorder (catalog source next to provider settings).
- Provider public surface at `api/src/providers/` (registry + types) for 2.6
  modularity phase 1; adapters still under `services/providers/<id>/`.
- Catalog SQLite write gate (`withSqliteWriteGate`) so RefreshArtist fetches can
  overlap under local-MB while commits stay single-flight.
- Album Associated videos section + track music-video icons that scroll to the
  matching video; `inline_only` video folder layout option.
- Download offer retry/fallback with yellow warning UX when a fallback offer
  completes (`completedWithWarning`).
- Video type filters (official / lyric / live) and strip-tags manage action on
  artist/album (`POST /api/v1/rename/retag/strip`).

### Changed
- Video placement: inline stereo linked videos, release-group gate, and
  auto-relocate of separated->inline videos when stereo audio is imported.
- RefreshArtist concurrency: Servarr remains 1; local-MB may run 2 when the
  write gate is active (do not raise further without measurement).
- tiddl download failures surface actionable stderr detail instead of Rich UI
  chrome.
- Wipe-oriented schema open path: no late open-39 `ALTER TABLE` additive
  migration helpers; fresh installs get `video_codec`/`width`/`height` from the
  CREATE TABLE baseline only. Existing non-39 DBs still refuse to start until
  wiped.

### Fixed
- World Gone Mad wrong-match: stricter structural title threshold and
  cross-release-group hybrid requires ISRC.
- Amy OST hybrid trackSources: HIRES tip wins over composite LOSSLESS slot badge
  for per-track quality display.

## [2.5.1] - 2026-07-22

### Added
- Artist delete from the Artist page (optional on-disk file removal) via a
  proper library delete path instead of a bare DB row delete.
- Deezer artist import sources: followed artists, favorite tracks, and
  playlists (gw-light API with `error: []` treated as success).
- Apple Music import: Made for You recommendations plus Library songs, with
  truncated editorial subtitles so Import list rows stay readable.
- Library selection-bar Preview Rename / Write Tags actions (Settings keeps
  templates and tag policy only).

### Changed
- Product voice: drop Lidarr-style marketing and UI copy from README, AGENTS,
  Settings/Naming, and related comments; TrackList drops dead Plex/provider
  column shims.
- Safer factory defaults for new installs: do not remove unmonitored files and
  do not create empty artist folders by default.
- MediaCover serves existing cached artwork immediately while preference
  refresh runs in the background; derivatives are prepared before clearing the
  previous cache variant.
- Hybrid album acquisition keeps the full composite provider album id set and
  falls back to coverage `trackSources` when ProviderItems lack MBIDs (e.g.
  trailing discs / Bastille GMTF stereo vol 3).
- Providerâ†’MusicBrainz ISRC matching prefers releases whose track/media counts
  match the provider album (stable MBID tie-break).
- Music-video matching treats shared ISRC as a strong twin signal; video refresh
  and affiliation navigation improvements.
- YouTube Music bridge upgrades bare `Mozilla/5.0` user-agents and maps expired
  cookie / liked-songs auth failures to a reconnect message (reconnect still
  required when cookies are expired).

### Fixed
- TIDAL Hits / editorial playlist import images prefer `squareImage` (and mix
  detail artwork) so landscape assets stop 403ing in the Import modal.
- Album organize can bind provider tracks to the selected release by ISRC when
  track/recording MBIDs were never written back onto ProviderItems.
- Manual Import / unmapped table layout clamps to the viewport instead of
  overflowing horizontally.
- Import Artists modal clamps long subtitles to two lines.

## [2.5.0] - 2026-07-21

### Added
- `SeedVideo` command executor so queued video seed jobs actually run.
- Database schema modules under `api/src/database/schema/` (catalog / files /
  commands / projections / search) with a thinner `database.ts` entrypoint.
- Frontend page splits for Settings sections, Library toolbar/artists tab,
  Album release switcher, Queue history panel, and UltraBlur helpers
  (`useUltraBlurHero`, color extract / bitmap render).

### Changed
- Catalog-first hybrid identity for download/import/organize/rename/retag:
  track numbers, titles, and slot binding come from `Tracks`/`Recordings` on
  the selected MusicBrainz release â€” never provider `match_evidence` positions.
- Hybrid album acquisition queues one `DownloadAlbum` with
  `acquisitionMode: "trackOffers"` (shared plan for manual + download-missing)
  instead of exploding into separate queue cards per source album.
- Inline music videos use one primary Plex file per audio stem + type suffix
  (`01 - Track-video.mp4`): download-missing collapses multi-provider offers for
  the same related audio/`-video`/`-lyrics`/`-live` slot (quality then provider
  preference), skips when that slot is already imported, and organize replaces
  a worse occupant at the primary path instead of writing descriptive or
  `{Provider-id}` siblings.
- Prefer-provider artist artwork walks `streaming.provider_priority`; album
  covers prefer the stereo slot's selected provider offer, then spatial, then
  other matches, then Servarr/canonical.
- UltraBlur heroes seed immediately when cached images are already complete,
  set `crossOrigin` before `src`, and stop remapping to slow on-the-fly
  `-250` cover derivatives.
- SQLite hot-path hygiene: prefer `col = 1` over `COALESCE(col,0)=1` and
  `IN (subquery)` over `OR EXISTS` on monitored/video filters.
- Removed dead similar-albums/artists surfaces, unused FileList, check-stream
  diagnostics, and dual monitor command-body keys.
- Video type filename helpers renamed to `resolveVideoTypeSuffix` (Plex-style
  suffixes retained).

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Apple Music album-tracklist music videos can carry a `cover` on
  `ProviderTrack` (Docker `tsc` build blocker).
- Frontend typecheck after WP7 splits (`SwitchableSlot`, Library toolbar /
  FilterMenu types, Queue history `onLoadMore`).

## [2.4.0] - 2026-07-20

### Added
- Amazon Music provider plugin: catalog, availability, artwork, lyrics when the
  external service supplies them, lossless/hi-res and Dolby Atmos quality
  mapping, and a non-interactive `amazon-music==1.7.7` download bridge. Amazon's
  official Web API is still closed beta, so this integration explicitly uses
  an unofficial external API/token and supports an alternate compatible API
  base URL. **Auth lists Amazon as Soon for 2.4.0** while the hosted token API
  (`amz.dezalty.com`) is unreliable; the plugin remains in-tree for re-enable.
- Spotify provider plugin: official Web API catalog/search via client
  credentials, artwork and Spotify-supplied previews, plus an optional
  `votify[librespot]==1.9.9` cookie-backed lossy-stereo downloader. Lossless,
  spatial audio, and video are not advertised, and operators remain
  responsible for complying with Spotify's terms. **Auth lists Spotify as Soon
  for 2.4.0** until connection is simpler than a Developer app; plugin code
  stays in-tree.
- YouTube / YouTube Music provider plugin: public catalog, artist releases,
  videos, synchronized lyrics, and lossy audio/video downloads through
  `ytmusicapi` + `yt-dlp`.
  Optional browser-header JSON and cookies enable account-library import
  sources and restricted/authenticated media without making public catalog use
  require a login.
- Deezer provider plugin: public Deezer API catalog/search and previews without
  authentication, plus MP3/FLAC downloads through Streamrip when the user
  supplies a Deezer ARL cookie.
- Provider authentication is manifest-driven: the Auth UI renders each
  plugin's declared credential fields and help text while retaining TIDAL's
  device login and Apple Music's wrapper login/2FA workflow. Providers may set
  `auth.comingSoon` to stay visible in Auth as Soon without accepting
  credentials (Amazon Music and Spotify use this for 2.4.0).
- The Docker image bundles each third-party provider runtime in an isolated,
  pinned virtual environment (`ytmusicapi`/`yt-dlp`, Streamrip,
  `amazon-music`, and Votify) so conflicting Python dependencies cannot change
  another provider's behavior. Provider diagnostics report credentials and
  backend readiness separately.
- Release switcher offer chips: each release row on the album page lists every
  matched provider offer as a selectable chip (provider mark, quality, match
  tooltip, hybrid indicator), so the user picks both the MusicBrainz edition
  AND which provider source fills the slot. The availability payload now
  reports the currently selected offer per slot.
- Apple Music download diagnostics explain the one-time wrapper Apple ID login
  when decryption fails with an "Invalid CKC" error.
- Album-bundled music videos (Apple Music deluxe/festival editions) download
  and import as first-class videos: they map onto the release's canonical
  video tracks, land in the video library with video naming, and register a
  provider video offer on the same recording standalone uploads dedupe to.
- YouTube Music ATVâ†’OMV counterparts: album-track refresh resolves the UI
  audio/video switcher via `get_watch_playlist`, persists the OMV as an
  album-scoped video offer (plus a video-slot track offer when the OMV id
  differs), and writes `provider_video_for` to the matched audio recording so
  download offers and inline video layout can sit beside the album track.
  Album tracks that are already official music videos (self-OMV, no separate
  counterpart id) also get a video offer without overwriting the stereo row.
- Provider-plugin boundary hardening: generic downloader-login auth routes,
  provider-neutral import decision types, default-provider fallbacks instead
  of hardcoded TIDAL, and removal of dead TIDAL quality tables from core.
- Fully self-contained Apple Music wrapper login from the Auth page: the
  Apple ID and password are handed to the decryption sidecar through the
  shared config volume (no docker socket, no credentials in compose files) and
  are never persisted by Discogenius; the 2FA code is submitted from the same
  page. Discogenius provisions the sidecar's supervisor entrypoint at boot, so
  fresh headless deployments work without the repo checked out.
- Docker Compose no longer uses an `apple-music` profile: `apple-music-wrapper`
  is a normal service in `docker-compose.yml` / `docker-compose.example.yml`
  with comments explaining how to delete the block if Apple Music downloads
  are not needed. `docker compose up -d` starts the full stack.
- Fresh databases create schema **v38** in one plain-`CREATE` pass (no
  `IF NOT EXISTS` ensure* path on empty DBs). Existing v38 databases open
  without re-running upgrade repairs; v38 is the floor for forward migrations
  after 2.4.0. Adds indexes for artist-scoped ProviderItems slot filters and
  ArtistMetadata name lookup.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Artist bios and album reviews now prefer streaming-provider editorial text
  in Settings provider order (`provider_priority`): the first authenticated
  provider that returns a non-empty bio/review wins. MusicBrainz artists no
  longer skip provider biography lookup; Apple Music `editorialNotes` are
  wired as bio/review sources alongside TIDAL. Album pages read stored
  `Albums.review_text` first and fall back to a priority walk of matched
  offers (then Servarr overview). Servarr overview remains hole-fill only and
  no longer overwrites an existing provider bio.
- Catalog refresh no longer freezes already-hydrated MusicBrainz release groups:
  artist refresh re-reconciles every scoped album (content_hash still skips
  unchanged payloads), album page load always re-syncs, and stub/video sync no
  longer early-returns just because rows already exist. Local MusicBrainz now
  also loads release labels/url-rels and release-group genres/links/aliases/
  ratings into curated SQLite columns, and recording ISRCs / video flags
  (including MusicBrainz video sync) persist on reconcile.
- Retag and album NFO writers now embed catalog genre/label alongside existing
  barcode (UPC) and ISRC: audio tags get GENRE / LABEL (Kodi/Picard/Jellyfin
  primary path), album.nfo gets Kodi `<genre>` / `<label>`, keeps Discogenius
  `<upc>`, and writes track-level `<isrc>` only inside `<track>` children (not
  album-root; Kodi has no album ISRC and Jellyfin/Kodi music libraries rely on
  embedded tags for identifiers consumers actually read).
- Retag writes a plain `RELEASECOUNTRY` (not a JSON array string), embeds
  `INITIALKEY` from provider musical key when present, and skips ReplayGain
  placeholders (`+0.00 dB`, peak `0.0` / `1.0`).
- Servarr metadata refresh preserves release barcodes with `COALESCE` (same
  pattern as recording ISRCs) so a later Servarr pass cannot wipe UPC filled by
  MusicBrainz-local mode.
- Hybrid album quality badges use the majority track quality in a composite
  stitch (ties break higher), so a few hi-res festival tracks no longer make a
  mostly-lossless album advertise Max.
- Settings: provider capability dialogs show badges only (tooltips keep the
  detail); settings rows use balanced Fluent-style vertical padding; copy is
  shorter and less technical across catalog, quality, monitoring, metadata,
  and naming.
- Queue/Activity: hide album tracklists until download/import is actually
  running; ignore stale client progress on requeued jobs; filter progress-tick
  SSE noise on the Active feed (stops completed-item flicker). Hybrid track
  jobs carry disc/track numbers into the queue UI.
- Downloads: up to two concurrent downloads when providers differ
  (`DISCOGENIUS_MAX_CONCURRENT_DOWNLOADS`, default 2). Organize refuses a silent
  TIDAL default when `provider` is missing (looks up ProviderItems instead) â€”
  fixes Apple Music videos named/tagged as TIDAL / Unknown Video. Hybrid album
  organize falls back when `release_mbid` does not match the source edition.
  Embedded cover preference uses the canonical release group (not the foreign
  source album). Lyrics sidecars are written whenever lyrics are embedded so
  retag does not false-positive. Failed imports clean staging folders; rename/
  retag settings scan up to 1000 files with an explicit Scan library action.
  Album folder naming templates can include `{Provider Name}` after the release
  year; organize now passes the provider into the naming renderer. Command
  workers re-read Settings from SQLite on every job so curation/naming changes
  (e.g. `include_videos`) apply without a container restart. Video offer upserts
  no longer wipe a known title with a null/empty refresh payload; video organize
  and seed prefer mapped provider titles over raw catalog payloads (fixes YouTube
  `videoDetails.title` â†’ `Unknown Video`). Video `computeExpectedPath` receives
  `provider`/`provider_id` so filenames stop defaulting to `{TIDAL-â€¦}`. Stereoâ†”
  spatial lyric sharing works across distinct recording MBIDs. Slot repair without
  tracklists prefers offers matched to the representative release.
- Video detail/list titles prefer a real ProviderItems title when the recording
  row is still `Unknown Video`. Settings release-type checklists use compact
  Fluent checkbox rows (two columns on wide cards).
- Apple Music progress no longer sticks at 50% for single-file downloads.

### Fixed (Apple Music downloads)
- One Apple catalog album can now fill both stereo and spatial slots: Atmos
  availability no longer hides the album from stereo matching, and its
  lossless/hi-res and Dolby Atmos traits remain attached to the stored offers.
  Track downloads compose `--song` with the selected slot's `--atmos`, `--aac`,
  or hi-res ALAC arguments instead of dropping the quality choice.
- Strict hybrid matching: multi-album provider stitches require catalog ISRC on
  every track (no title/duration-only hybrids; Servarr mode without ISRCs forms
  none), drop the previous 4-album cap, and rank complete covers of the same
  MusicBrainz release by quality with hybrid and direct offers treated equally
  so TIDAL MAX beats Apple HIGH. Hybrid quality badges use the majority album
  quality in the stitch (ties break higher). Hybrid explicit badges aggregate member
  albums (any explicit â†’ E). Apple browser preview remains 30-second
  catalog clips only â€” full-song Apple streams are FairPlay DRM and not available
  as a TIDAL-like third-party progressive preview. Dolby Atmos from Apple and
  TIDAL remain equally scored; equal-coverage ties use provider preference order.
- Album-bundled Apple videos whose downloader filenames contain a track number
  and title instead of an Apple resource id are matched deterministically to
  same-provider album VIDEO rows by position/title. Ambiguous files remain in
  staging rather than being attached to the wrong canonical video.
- The Apple downloader can no longer hang a download slot on errors: it is
  spawned with stdin closed and `exit-on-error` enabled, so failures return to
  Discogenius's bounded, resumable queue retry policy instead of entering the
  upstream interactive retry loop (which spins forever when stdin is at EOF).
  Lyric embedding stays force-disabled because the upstream binary
  crashes (nil TTML) on tracks without lyrics â€” both constraints are pinned by
  tests.
- Apple Music no longer advertises catalog lyrics: the supported catalog API
  does not expose a lyrics resource, and raw TTML is not synthesized as LRC.
- The wrapper supervisor survives failed logins (previously a failed login
  attempt terminated the sidecar) and restarts the decryption server after
  login attempts.
- Provider credential saves never store the wrapper Apple ID or password in
  token.json (regression from an intermediate implementation; existing token
  files are scrubbed on next save).
- Provider preference order: the Settings provider list is now reorderable
  (drag or arrow buttons); the first provider is the default and wins
  equal-quality/equal-coverage matching tie-breaks (`streaming.provider_priority`,
  `PUT /api/v1/provider/priority`). Equal-merit offers no longer fall back to
  alphabetical provider order.
- Apple Music preview playback: track previews (30-second AAC clips) and
  music-video previews now play in the browser through the same signed
  streaming path as TIDAL.
- Apple Music download provisioning: the image now bundles a static MP4Box
  (GPAC 2.4) and Bento4 mp4decrypt, and the managed downloader config follows
  the app's video-resolution setting. Download routing honors each slot's
  selected provider instead of always dispatching to the default downloader.
- 4K (2160p) music-video quality option. Every resolution remains selectable
  and falls back to the provider's best available rendition; TIDAL requests
  clamp to 1080p while Apple Music passes the chosen ceiling per job and
  recognizes catalog videos marked as 4K-capable.
- Right-click or touch long-press on a library card enters selection mode with
  that card selected.

### Added (video pages)
- The video page lists every provider offer for the video as selectable chips
  (provider mark, quality, tooltip with a link to the provider's public video
  page); the selection drives both preview playback and download.
- Videos that appear on an album (e.g. Apple Music bundled music videos) show a
  queue-style "Appears on" row (cover + title, plus disc/track position when the
  video sits on a release tracklist). Clicking opens the album and scrolls to
  that track when a MusicBrainz track id is known.

### Changed
- Library track rows now use one shared Fluent grid with fixed Provider,
  Available, and Local quality columns, so headers and rows stay aligned and a
  downloaded file's measured quality is no longer confused with the selected
  remote offer. Provider and neutral MAX/HIGH/NORMAL/LOW filters now apply to
  tracks as well as albums; provider filters also apply to grouped videos.
- Provider-native quality strings collapse to one semantic badge per neutral
  tier (with video resolutions kept as resolutions), preventing equivalent
  MAX/lossless/lossy labels from producing badge stacks. Album release offers
  expose clean/explicit state and use a Fluent selected surface/checkmark
  instead of an ambiguous outline.
- Canonical artwork is the default across UI caches, saved cover sidecars, and
  embedded audio artwork. Settings can opt into provider-first artwork; both
  modes retain the other source as fallback, with Cover Art Archive in the
  canonical album path and Servarr/Fanart-derived artist imagery where present.
- Provider-specific download backends remain the architecture of record rather
  than adding OrpheusDL beneath Discogenius's existing plugin/queue layer.
  `spotDL` is not used as a Spotify downloader because its audio comes from
  YouTube; the per-provider feasibility and revisit criteria are documented.
- Provider connection cards moved to a single priority-ordered list with a
  Fluent details modal (status, capability summary, connect/disconnect) instead
  of inline disclosure rows.
- Provider capability copy is consistent across services (lossless ceiling,
  Dolby Atmos, video resolution) â€” Apple Music now declares the same explicit
  quality strings as TIDAL.
- Dashboard queue/activity loading skeletons mirror the real Active/History
  dual-column layout and follow the shared delayed-loading policy, as do the
  unmapped-files table and import modal.
- Import modal per-artist status icons use the Fluent colored icon family.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Apple Music video downloads now pass `--mv-max` per job from the app's video
  quality setting (including 4K/2160p), matching the managed downloader config.
- Dual-capability Apple/Amazon albums (stereo + Atmos on one album id) now
  advertise a spatial offer in the release switcher from stored quality tags,
  and album refresh preserves those tags instead of wiping them.
- Fresh installs default Spatial audio and Music Videos off, with Ultra HD as
  the default video quality target; Settings exposes
  preferred artwork source (canonical vs streaming service) and embed-video-
  thumbnail. Queue status icons are smaller; Activity icons are consistently
  larger; library video list columns share one grid alignment.
- Import lyric materialization and LRC/TXT sidecars are wired through download
  import; provider-registry tests follow the DB-backed streaming config.
- Queue drag/arrow reordering now changes the downloader's effective execution
  order even across priority/trigger boundaries. Deleting an active download
  aborts only that provider job without pausing the queue; deleting an active
  import waits for cooperative safe-boundary cancellation, cleans staging, and
  preserves files already organized into a library.
- Grouped video rows retain every `(provider, provider id, quality)` offer.
  Filtering to Apple/TIDAL/YouTube chooses that provider for the row action,
  grouped provider/quality badges stay paired, and canonical `recording_id`
  files reliably mark the grouped video downloaded without cross-provider id
  collisions.
- Music-video thumbnails are downloaded through the owning provider, embedded
  after tagging, and reflected in `TrackFiles`. MP4 metadata rewrites preserve
  attached pictures and custom MusicBrainz/provider atoms; M4A cover replacement
  likewise preserves custom tags through a dedicated Mutagen runtime.
- Download imports now resolve lyrics immediately, persist synchronized lyrics
  as `.lrc` and unsynchronized lyrics as Lidarr-compatible `.txt` sidecars,
  track both in `LyricFiles`, and pass the same resolved value into
  the audio tag writer. TIDAL's tiddl and Spotify's Votify are allowed to emit
  their native synced sidecars, while Apple/Spotify/Deezer tracks can reuse a
  cached or remotely fetched lyric from another provider when both offers map
  to the same MusicBrainz recording. Failed lookups are cached for the import
  retag pass instead of being repeated during preview and write.
- YouTube Music lyrics are converted from ytmusicapi timestamp objects into
  provider-neutral plain text and LRC. Public live validation succeeded against
  Bastille's â€œGive Me the Futureâ€.
- YouTube downloads ship with the required EJS challenge-solver dependency and
  an explicitly enabled Node 22 runtime. The old Node 20/bare-pip image made
  yt-dlp warn that no supported JavaScript runtime was available and could omit
  formats. The bundled TIDAL downloader is also updated to `tiddl==3.4.4`.
- Provider resource lookups in the download processor are keyed by the full
  `(provider, entity type, provider id)` identity, including album-track and
  selected-slot fallbacks. Equal numeric ids from TIDAL and Apple Music can no
  longer resolve to each other's catalog or download rows.
- Provider resource IDs and persisted import paths are confined to the
  configured download root before any backend creates, renames, imports, or
  cleans files. Amazon output IDs receive the same containment checks.
- Provider credential handling is hardened: Deezer disconnect removes the
  Streamrip ARL copy, YouTube drops cross-domain cookies from browser exports,
  Spotify/Amazon auth probes have bounded deadlines, and Amazon custom API
  bases reject redirects, embedded credentials, private DNS targets, and
  cleartext public endpoints unless private self-hosting is explicitly enabled.
- Live Deezer album payloads that omit `track_position` now preserve their
  authoritative array order, avoiding a whole release being matched as track
  number zero.
- Global search finds artists that are not in the library again (remote
  canonical discovery was only enabled while the library was empty).
- Apple Music hi-res albums are no longer reported as 16-bit: the provider now
  takes the best `audioTraits` entry instead of the first (Apple lists traits
  lowest-fidelity first).
- The same music video from two providers now dedupes onto one canonical
  recording with provider links from both; genuinely different uploads
  (audio-only, lyric video, live) stay separate via variant classes and a
  duration guard. A parenthetical qualifier one provider omits (TIDAL
  "SAVE MY SOUL" vs Apple `SAVE MY SOUL ("FROM ALL SIDES" Tour)`, identical
  durations) no longer defeats the match, and every video refresh retro-merges
  duplicate recordings that predate the current rules, repointing offers and
  files to the surviving recording.
- Video offer actions now respect provider capabilities: unavailable offers
  are hidden, download-only YouTube offers do not break Play when a TIDAL or
  Apple preview exists, and the player/offer controls are keyboard-accessible
  Fluent UI controls. Unknown-quality offers remain selectable.
- Video downloads no longer fail with "Resource not found": deduped videos are
  referenced by canonical recording id, which the queue, the download
  processor (including retries of previously-failed payloads), and the preview
  signing route now resolve to the preference-ranked provider's actual video
  offer instead of sending the internal id to a provider API. Apple-only
  videos preview and download standalone as a result â€” both paths previously
  hardcoded TIDAL.
- Video metadata seeding queries the provider that owns the resolved offer
  rather than always the default provider.
- Download Missing queues one job per canonical video recording (rather than
  one per normalized base title), scopes installed-file checks to the owning
  provider, and resolves the exact selected offer before falling back to
  provider preference. Official, lyric, audio-only, visualizer, and live
  variants therefore remain independently downloadable without duplicate jobs
  for equivalent cross-provider offers.
- API tests are hermetic again: the runner isolates `DISCOGENIUS_CONFIG_DIR`
  so live provider tokens in `./config` cannot change test results.
- Artist top-track previews play again: the playback signing route no longer
  rejects tracks that carry a direct provider track id when no canonical match
  edge exists for that provider.
- The playing track row no longer shows doubled stop icons (a bundled filled +
  regular icon pair was force-displayed by a style override) and the track
  number no longer shines through the stop overlay.

## [2.3.4] - 2026-07-15

### Added
- Library artist import now starts with a connected-provider picker, previews
  the provider artists before enqueueing, supports select-all and shift-range
  selection, and reports per-artist progress with grouped success, skipped,
  unmatched, and failed results.
- Library cards now support Lidarr-style selection mode in grid and list views.

### Changed
- Fluent action icons now provide regular and filled variants throughout the
  frontend so Fluent UI can apply its native hover/pressed icon treatment.
- Library collections, selection surfaces, and queue rows share tokenized
  content insets and symmetric row padding.
- Library artist actions now use explicit `Curate` and `Download missing` copy.

### Changed (UX polish)
- Page-level loading skeletons (Library tabs, artist and album pages) now
  follow a shared delayed-loading policy: sub-second cached loads render
  without a skeleton flash, while slow loads still show the skeleton after a
  short grace window.
- Unmapped-file deletion now confirms through a Fluent dialog with destructive
  styling instead of a browser `window.confirm` prompt.
- Failed activity entries use the Fluent colored failure icon, matching the
  queue's colored success/failure icon family.
- Dashboard compact empty states center the icon and heading as a unit on
  mobile.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Library selection mode now toggles card selection when clicking anywhere on
  a card, Lidarr-style, instead of navigating to the detail page.
- Import-artists source rows no longer render a doubled chevron icon.
- The library listing no longer shows unhydrated credit-seeded artist shells
  whose display name is still a raw MusicBrainz ID; they reappear once
  monitored or hydrated with real metadata.
- TIDAL playlist and mix artwork is normalized into renderable image URLs, and
  personalized My Mix entries are loaded from TIDAL's collection page alongside
  home/editorial lists.
- Provider imports no longer terminate their progress stream when one artist
  fails; failures remain item-level while the rest of the selection continues.
- Completed queue rows no longer reserve trailing action spacing when no action
  is present.

## [2.3.3] - 2026-07-15

### Changed
- Artist pages now show five top tracks initially while retaining the expandable
  indexed top-100 list.
- Rename and retag previews now share Lidarr-style default selection, tri-state
  select-all, shift-range selection, selected counts, and consistent change rows.
- Queue, unmapped-file, library, rename, and retag selection now use the shared
  Lidarr-style selection model, including select-all-visible and shift ranges.
- Card, table, artist, and album loading skeletons now mirror their rendered
  layouts more closely and follow Fluent UI loading/accessibility guidance.
- Artist and album UI artwork caches now retain only 500px and 250px derivatives;
  full-resolution originals are reserved for managed library directories. Video
  artwork retains its 720p source alongside UI derivatives.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fresh spatial-audio and music-video imports now embed canonical MusicBrainz,
  provider, and quality metadata before import completion.
- Known spatial downloads no longer enter unnecessary fingerprinting, and
  import-time tag application no longer performs optional lyric lookups.
- Tag writing now handles database file extensions consistently and no longer
  writes synthetic zero ReplayGain values when the provider supplied no value.
- Video retag work now reports per-file progress and cooperatively honors
  cancellation between files.
- Download imports now refresh full provider track metadata before tagging so
  ReplayGain, peak, and copyright omitted by bulk catalog responses are retained.
- Provider track persistence now normalizes camel/snake-case supplement fields,
  retains track copyright, and skips redundant import-time provider calls when
  ReplayGain, peak, and copyright are already materialized.
- Monitored-only remains the default library/artist preference, but falls back to
  showing all content on tabs and artist pages that have no monitored items.
- Shared media cards are keyboard-focusable and activate with native link/button
  key semantics.
- Fixed empty-library catalog search, the empty-state artist-import button, and
  replaced search-flyout skeletons with a single progress indicator.

## [2.3.2] - 2026-07-15

### Added
- Added maintained `ArtistTopTracks`, `AlbumLibraryIndex`, and
  `TrackLibraryIndex` projections so top tracks and library album/track pages
  page, filter, and sort compact indexed data instead of walking the full
  MusicBrainz track catalog at request time.
- Added partial video-library sort/filter indexes and regression coverage for
  canonical video rows, provider offers, downloaded files, and legacy-row
  exclusion.

### Changed
- Artist top tracks now rank provider-priority popularity after matching, keep
  a durable top-100 set, and render 25 initially with an expandable full list.
- Global search is local and indexed by default; remote catalog discovery is
  explicit and remains available through lookup flows or `remote=true`.
- Optional missing lyric downloads moved out of the synchronous media-import
  loop into the durable library-metadata backfill. Provider-delivered sidecars
  are still imported immediately.
- Retired redundant multi-million-row track indexes whose keys were already
  covered by unique or composite indexes.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed album, track, video, artist top-track, search, release-availability,
  and queue reads that became multi-second or minute-long synchronous SQLite
  scans on established libraries.
- Fixed artist and album detail pages repeatedly refetching their complete
  payload for unrelated queue activity while downloads were active.
- Fixed artist and album preview controls using different provider identity
  fallbacks. Downloaded files are now selected first on both surfaces, with a
  browser-compatible provider preview used only when needed.
- Fixed active queue cards using a separate artwork path; active, queued, and
  history rows now resolve the same canonical cover renderer used by library
  pages.
- Fixed TIDAL artwork supplementation to retain origin/highest-resolution
  assets, and discard generated proxies when they are not smaller than their
  source.
- Fixed provider-popularity supplementation, monitoring-cycle authority,
  video import artist identity, canonical file linkage, expected paths, and
  post-import tag application found during live download/import validation.

## [2.3.1] - 2026-07-14

### Added
- Added maintained full-text indexes for track, artist, album, and video search
  so global search no longer walks the multi-million-row catalog tables.
- Added startup repair for legacy music-video files and sidecars that were
  attached to provider-only artists instead of their canonical MusicBrainz
  artist.

### Changed
- Artist pages now render their identity and actions immediately while albums,
  tracks, and videos load independently, persist one shared filter preference
  across artists, default to monitored content, and move actions into overflow
  before the filter/view controls clip.
- Fresh installations now use the validated monitoring, quality, naming,
  fingerprinting, and library-folder defaults while keeping spatial audio and
  music videos disabled and Servarr Metadata Server as the catalog source.
- Artwork derivatives are retained only when they are smaller than the source;
  oversized stale proxies transparently fall back to the original asset.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed scheduled monitoring cycles dropping their cycle authority between
  provider matching and curation, which prevented `DownloadMissing` from ever
  being queued after monitored-artist refreshes.
- Fixed album, track, video, artist-page, and download-filter queries that
  synchronously scanned large catalog tables and stalled the entire API.
- Fixed downloaded/not-downloaded filtering on artist albums, tracks, and
  videos, plus the empty-state flash during staged artist-page loading.
- Fixed TIDAL video imports creating duplicate plain-name artist directories;
  imports now resolve through the provider offer's canonical recording and
  MusicBrainz artist, including thumbnails and NFO sidecars.
- Fixed video-sidecar rename previews preferring a recording MBID over the
  provider video id, which could give the thumbnail a different stem from its
  video.
- Fixed ID-only rename commands launching library-wide statistics, sidecar,
  and empty-folder passes after moving a single file.
- Fixed provider artwork enrichment joins and preserved TIDAL origin/max-size
  assets as the source for album, artist, and video artwork fallbacks.
- Fixed imported audio identity/enrichment paths so real downloads retain their
  canonical integer links, expected path, embedded MusicBrainz metadata,
  ReplayGain, lyrics, covers, and NFOs without an immediate rename or retag.

## [2.3.0] - 2026-07-09

### Changed
- Fix clipped action buttons on artist and album detail pages
- Unify artwork pipeline and fix video handling
- Fix provider matching and speed up MusicBrainz-mode refresh
- Fix Docker build reproducibility and provider-item schema compile errors
- Refactor provider item handling and database schema
- Fix UI glitches, active download cover art, and unmapped files metadata detection
- Fix UI glitches, queue artwork, and video handling

## [2.2.1] - 2026-07-05

### Changed
- Simplified queue live-refresh ownership: SSE progress is now the primary live
  signal, with slower query refetches left as a structural fallback instead of a
  competing one-second full refresh.
- Tightened queue, activity, artist, and album UI behavior for the
  persistent-deployment path: mobile empty states are more compact, detail-page
  action rows overflow before labels clip, queue child rows no longer repeat the
  parent download/import label, and badge colors use the provider/type/quality
  accent palette with theme-aware glass tints.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed queue progress events that carried `commandId` but not `jobId`, which
  caused dashboard progress to appear stale until a manual reload.
- Fixed retry/delete guards for failed queue rows so stale failed downloads can
  be cleared or retried unless that exact command is still actively processing.
- Fixed scheduled monitoring cycles with no due artists so they stop cleanly
  instead of chaining repeated no-op refresh, rescan, and Download Missing
  commands.
- Fixed canonical video curation when provider availability is required; videos
  without a provider offer are now unmonitored instead of remaining queued.
- Fixed immediate post-import retag prompts by resolving freshly imported files
  through provider/canonical identities and falling back to matched provider
  ReplayGain/peak metadata when canonical recording supplements are not yet
  populated.
- Fixed active queue cover art fallback for grouped items and kept track version
  disambiguation in seeded album queue rows.

## [2.2.0] - 2026-07-05

### Added
- Added local MusicBrainz-docker catalog mode. Discogenius can now read the
  MusicBrainz Postgres schema directly, use the co-located `/ws/2` search when
  available, and route search, refresh, matching, artist lookup, manual match,
  and credited-release discovery through the selected catalog provider.
- Added the first streaming-provider plugin contract slice. Providers now expose
  manifests for auth mode, integration/download source, resource-id kinds,
  import capabilities, quality mapping, diagnostics, and setup notes; TIDAL and
  Apple Music publish the same core contract.
- Added Apple Music's offline integration slice: provider API mapping, library
  artist and playlist import-source contracts, credential-save UI/API paths,
  storefront validation, downloader invocation shaping, progress parsing, and
  diagnostics. Live Apple download validation remains a 2.2.1 follow-up.
- Added documentation for provider/plugin dependencies and Apple downloader
  selection. Small direct-spawn provider tools are pinned and diagnosed; larger
  stateful infrastructure such as MusicBrainz-docker remains user-managed.

### Changed
- MusicBrainz local settings now accept a host-oriented value and derive the
  Postgres DSN plus optional search endpoint. Legacy `musicbrainz_url` and
  `MB_LOCAL_WS_URL` compatibility paths were removed while configuration is
  still pre-release and actively changing.
- TIDAL/tiddl progress now carries provider track identity from native
  downloader item context, so queue snapshots and SSE can prefer provider-id
  track matching instead of title matching.
- Authentication, provider status, and diagnostics UI were generalized beyond
  TIDAL and aligned with the glassy Fluent styling used elsewhere in the app.
- Badge styling, shared track lists, top tracks, album track rows, queue cards,
  and history rows were tightened for consistent provider/type/quality display
  and stable download/import state rendering.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed TIDAL download/import validation issues found in the live release pass:
  new imports now persist measured file duration, artist statistics refresh
  after targeted imports, completed download-state track rows finish as
  completed, and retag status no longer immediately asks to rewrite freshly
  imported TIDAL tracks.
- Fixed queue artwork and video thumbnail regressions, search-result artwork in
  local MusicBrainz mode, album/top-track quality duplication, and several
  badge-order/opacity inconsistencies reported during browser QA.
- Fixed container/library-root permission handling for fresh Docker runs.

## [2.1.1] - 2026-07-03

### Added
- Added a provider-track evidence contract for future streaming plugins.
  Provider album-track API results are now materialized as
  `ProviderItems(entity_type='track')` rows keyed by provider track id and
  linked to MusicBrainz tracks by selected-release medium/position. Album
  provider rows no longer carry duplicated `data.tracks` blobs.
- Added a tiddl progress wrapper that exposes per-track byte progress and
  album item-count progress to Discogenius while preserving tiddl as the
  downloader. Queue cards can now show active track progress, completed
  download state, and import state without relying on tiddl's terminal-only
  Rich progress display.

### Changed
- Download and import now run as one durable lifecycle row. Album, track, and
  video download commands remain active through the import phase and then move
  to history as a single completed or failed item.
- Album imports now match staged files by provider track id only. tiddl stages
  audio as `{album.id}/{item.id}` and videos as `{item.id}`, then the organizer
  resolves the staged provider id through `ProviderItems` to the canonical
  MusicBrainz track or recording. Title, ISRC, position, and album JSON overlay
  fallbacks were removed from the download import path.
- `DownloadMissing` is now a bounded coordinator instead of a backlog
  materializer. It recomputes monitored missing media from canonical state and
  keeps a small buffer of concrete download jobs instead of queuing tens of
  thousands of commands at once.
- Queue, history, status, and stats reads were reworked for large backlogs:
  started-job progress snapshots avoid full backlog scans, queue pagination
  sorts ids before loading payloads, queue positions use window functions, and
  hot dashboard reads use short event-invalidated caches.
- Queue cards were aligned across active and history rows. Desktop keeps title
  and artist on the left with badges and progress/status indicators on the
  right; mobile keeps the stacked layout. Track rows use a spinner for active
  download/import, the Discogenius orange checkmark for downloaded, and the
  Fluent color checkmark once download and import are both complete.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed dashboard and Library request fan-out loops caused by unstable query
  invalidation identities and invalidate/refetch double-firing.
- Fixed progress-stream startup under heavy queues; SSE snapshots now map only
  active work and progress ticks carry the current track list so import rows
  can show the active spinner immediately after the download-to-import handoff.
- Fixed stale Active queue cards when browser-side live ticks are missed. The
  dashboard now refreshes the active first page once per second with a bounded
  timeout and replaces stale first-page rows instead of merging completed rows
  back into Active.
- Fixed stale or partial provider-track rows causing provider-id staged files
  to miss during import. The organizer now refreshes provider track evidence
  once when a numeric staged provider id is not present, then retries the exact
  provider-id match before failing.
- Fixed empty or missing download workspaces producing opaque import errors.
  Imports now recover already-imported files when possible, otherwise they
  emit a retryable re-download failure.
- Fixed Docker/local runtime health for the validated container by ensuring the
  configured library roots are writable by the application user.
- Fixed boot/loading and error surfaces: route fallbacks use Fluent spinners,
  the boot page uses the larger logo with the blur-glow pulse, and error pages
  use the Fluent color error icon.

## [2.1.0] - 2026-07-02

### Added
- Added a general provider artist import flow. TIDAL followed artists, playlist
  sources, and explicit provider artist selections can now queue durable
  background imports with streamed progress and clear monitored / already in
  library / unmatched / failed counts.
- Added System Status diagnostics for runtime health, paths, native tools,
  download backend readiness, provider capabilities, request pacing, and
  provider artists that were skipped because they could not be matched safely.
- Added release and artist rename/retag command surfaces backed by the command
  queue, plus canonical metadata sidecar, artwork, lyric, and tag regeneration
  paths.

### Changed
- Refresh, provider matching, curation, rescans, and missing-download work now
  follow the Lidarr-style command model more closely: typed executors, bounded
  worker concurrency, durable queue ordering, exclusive housekeeping, and
  process-level failure guards prevent worker failures from taking down the API.
- Large-library refresh throughput was reworked around short SQLite writes and
  indexed lookups. Unchanged catalog rows are skipped by content hash, raw
  catalog JSON blobs were removed from the fresh schema, and the video matcher
  now resolves audio candidates once per artist outside the write transaction.
- Provider-to-MusicBrainz matching now uses canonical provider URL evidence
  before falling back to names. TIDAL, Apple Music, Spotify, SoundCloud, and
  YouTube-style resource URLs normalize through one provider-neutral identity
  parser; aliases are used with ambiguity protection for artist import.
- Cover art and video thumbnail resolution now go through the shared
  canonical-first media-cover pipeline, with provider artwork used as a fallback
  through provider interfaces rather than service-specific core logic.
- Library, album, and artist track lists now share one polished table/list
  component with consistent quality badge ordering, hover playback controls,
  column sizing, mobile behavior, and downloaded-state display.
- Settings were simplified around outcome-focused controls: metadata embedding
  is always complete when tag writing is enabled, artwork filenames/resolution
  controls were removed, and the page copy was trimmed to plain user-facing
  language.
- Naming and audio-tag writing were reviewed against Lidarr. The naming parser
  now handles reserved Windows device names and additional genre/disambiguation
  tokens; tag writing now covers manual-import policy correctly and accepts more
  imported audio formats.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed crash loops and stale active tasks under heavy provider import load by
  catching worker-pool rejections at the command executor and global process
  layers.
- Fixed SQLite write-lock livelock from video matching by replacing a
  multi-minute per-video candidate query inside a transaction with an indexed
  per-artist lookup measured at sub-second runtime on the user's large library.
- Fixed command worker starvation where one concurrency-capped command type
  filled the candidate window and prevented other queued work from starting.
- Fixed `no such column` regressions from removed file/provider shadow columns
  in history, queue, import, retag, sidecar, and library-file paths.
- Fixed top-tracks placement and limits on artist pages. Top tracks now render
  after all release sections and before videos, and can expand up to 100 tracks.
- Fixed video curation, video thumbnail persistence, video-card spacing, video
  page artist links/images, and playback routing for downloaded videos.
- Fixed global library track cover loading, popularity sorting, and table
  spacing regressions on the Library page.
- Fixed the API test runner so the full API suite is executed reliably instead
  of silently matching only a subset of files through a shell glob.

### Removed
- Removed backwards-compatibility migration/backfill code and legacy schema
  shadows that only existed for old runtime data. Fresh schema version 34 is the
  clean baseline for this release.
- Removed the old followed-only import UI and duplicate/special-case library
  track-list implementation.

## [2.0.10] - 2026-06-24

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- **The container no longer freezes and goes `unhealthy` under heavy refresh load.** `better-sqlite3` is synchronous, so any wait on the single SQLite write lock blocks the entire Node event loop. The main (HTTP/SSE) thread used a 15s `busy_timeout` plus a synchronous retry backoff, so one contended write (chiefly the `markProcessing` job-claim) froze every request, SSE stream, and `/health` probe for ~30s while worker threads held the lock during a large refresh â€” exactly the "scanned 1000 artists then became unreachable" symptom, and the source of the `database is locked` errors on big-discography artists. The main thread now fails fast (`busy_timeout = 1000ms`, a single quick retry) and is retried at the next scheduler tick instead of freezing, mirroring Lidarr's 100ms request-path `busy_timeout`. Worker threads keep the generous 30s timeout + 8 retries because they run off the event loop. Measured under live refresh load: `/health` ~85ms (was timing out at 30s), event-loop lag p99 ~20ms / max bounded ~2s (was 25â€“30s), zero `database is locked`.

### Changed
- **Large catalog write transactions are chunked (`runChunkedWrite`).** A big artist's refresh previously upserted its entire catalog (hundreds of release groups, thousands of tracks) in one transaction, holding the write lock long enough to starve concurrent workers and time out the main-thread claim. The MusicBrainz catalog hydration (`servarr-metadata-proxy` artist/release-group sync) and provider-album offer writes now commit in bounded chunks so the lock is released between batches.
- **`AlbumReleaseMedia` folded into `AlbumReleases.data`.** Release medium/disc summaries now derive from the MusicBrainz release JSON instead of a separate table.
- **`TrackFiles` no longer carries provider-shadow `album_id`/`media_id` columns.** File/sidecar joins resolve through canonical MusicBrainz identity and provider `ProviderItems` provenance; the legacy columns are removed from the fresh schema, with provider identity aliased only at API compatibility boundaries. Import, manual import, rename/tag, search, disk-scan, download-state, stats, and sidecar replication paths were converted.
- **v1 API resource routes normalized to Lidarr's singular-controller convention.** System tasks moved to `/api/v1/system/task`, managed playable files to `/api/v1/mediaFile`, streaming provider status to `/api/v1/provider`.
- **Artist page reads are now read-only projections.** `getArtistPageDb` no longer runs a provider-selection write pass or per-card Servarr metadata hydration on the request thread â€” first-load artwork hydration is left to refresh workers â€” fixing multi-second artist-page loads under refresh load.
- **Popularity sort works for artists and albums.** TIDAL album popularity is carried through provider mapping/refresh into `Albums.popularity` (with provider-snapshot fallback), exposed in the album/artist list contracts, and album sort uses a real popularity expression instead of falling back to release date.

## [2.0.9] - 2026-06-23

### Changed
- **Upgrade checks now use cutoff/history semantics instead of a materialized ledger.** `CheckUpgrades` still evaluates installed files with `UpgradableSpecification` and queues normal download commands, but no longer reads or writes `upgrade_queue`.
- **No-improvement upgrade loops are guarded by command history.** A recent completed upgrade download/import for the same provider item or album suppresses immediate requeue when the installed file still fails the cutoff, replacing the old skipped-row memory.

### Removed
- **`upgrade_queue` was removed from the fresh schema.** Import completion no longer clears upgrade ledger rows, and the baseline schema test now asserts the table is absent.

## [2.0.8] - 2026-06-23

### Removed
- **Similar-artists section removed.** It was populated exclusively from TIDAL's `getSimilarArtists` into legacy `ProviderSimilarArtists`; MusicBrainz/Servarr Metadata Server has no similar-artist concept and Lidarr has no such section. Per the canonical-source-of-truth policy (providers download + supplement canonical columns only, never seed parallel catalogs/features), the artist-page "Similar Artists" module, its read (`artist-query-service`) and population (`refresh-artist-service`), and the `ProviderSimilarArtists`/`ProviderSimilarAlbums` tables were retired. Top-tracks stays (already MusicBrainz-driven).
- **Dead provider-catalog repair helpers removed:** `version-grouper` and `module-fixer` had no production imports and only wrote/derived data from legacy `ProviderAlbumArtists`/`ProviderAlbums` catalog tables. Removing them shrinks the remaining DB-alignment surface to active read/write paths.

### Changed
- **DB alignment Phase 1 (TrackFiles canonical-first), foundational step:** housekeeping now runs a `backfillCanonicalTrackFiles` pass that resolves and COALESCE-fills the `canonical_*_mbid` columns for any `TrackFiles` row still relying on the legacy `media_id`/`album_id` provider linkage (NULL-only, never overwrites, idempotent). This closes canonical gaps on older/pre-canonical-column rows so file lookups/dedup can later switch off the legacy ids without orphaning files. New downloads/imports already populate these on write; a real-DB dry-run confirmed 0 orphan-risk and 100% canonical resolution.
- **Library-file dedupe is now canonical-aware:** the housekeeping dedupe runs a canonical pass keyed on release-specific track identity for audio (`canonical_track_mbid`, `file_type`, `library_slot`) and recording identity for videos (`canonical_recording_mbid`, `file_type`, `library_slot`) in addition to the legacy `(media_id, file_type)` pass, while never merging stereo and spatial copies.
- **DB alignment Phase 2 has started with library-file listings:** `library-files-query-service` now decorates file rows from canonical `TrackFiles` identity, `Recordings`, and `ProviderItems` instead of joining `TrackFiles.media_id`/`album_id` to `ProviderMedia`/`ProviderAlbums`. This lets canonical-only file rows report provider source quality correctly while preserving legacy `album_id`/`media_id` fields in the API response during the migration.
- **Activity/download history descriptions now resolve from canonical provider items:** `command-history` no longer reads `ProviderAlbums`/`ProviderMedia` to label queued or completed download jobs. It resolves provider ids through `ProviderItems` and the canonical MusicBrainz graph, so canonical-only album/track/video jobs display useful activity text without legacy rows.
- **Track/video scan freshness checks now use canonical provider items:** `scan-refresh-state` no longer reads `ProviderMedia.last_scanned`; it evaluates track and video refresh due-ness from `ProviderItems.updated_at` joined through canonical release and artist identity.
- **Refresh policy now uses canonical release/provider state:** `refresh-policy` reads artist release freshness from canonical `Albums.first_release_date`, and its track/video freshness helpers read `ProviderItems.updated_at` instead of legacy provider scan columns.
- **TIDAL album download progress now falls back to canonical provider items:** when a provider album has no selected canonical release yet, the TIDAL download-progress track list is built from `ProviderItems` instead of `ProviderMedia`, so provider-only fallback progress works without legacy media rows.
- **Import matcher fingerprint candidates now resolve through canonical provider items:** `import-matcher-service` no longer joins fingerprinted `TrackFiles` to `ProviderMedia` to find candidate albums; it resolves album provider ids from canonical `TrackFiles` identity plus `ProviderItems`.
- **`library-files.ts` is now fully canonical (no `ProviderMedia`/`ProviderAlbums` reads):** video naming/path resolution, inline-vs-separated video layout (incl. the inline videoâ†’audio match), the video library-root routing, and the previously-converted audio path computation all resolve from the canonical graph + `ProviderItems` (videos via `getCanonicalVideoMetadataForRow`, which uses `ProviderItems.recording_id` for mbid-less provider videos). Removed dead helpers (`getAudioRoot`, lookup-row types). The inline-video layout test was migrated to seed canonical video `Recordings`/`ProviderItems`.
- **Metadata backfill now discovers sidecars from canonical `ProviderItems`:** `library-metadata-backfill` no longer joins `TrackFiles` through `ProviderMedia`/`ProviderAlbums` to find albums, tracks, videos, or video tag metadata. Album sidecars resolve from canonical release groups/slots plus album `ProviderItems`; lyrics/video sidecars use `TrackFiles.provider_id` and `ProviderItems` and carry provider/canonical identity into sidecar rows. Added a canonical-only regression test with zero legacy provider rows.
- **Metadata sidecar writers now fall back to canonical/provider-item metadata:** `metadata-files` no longer uses `ProviderAlbums`/`ProviderMedia` for local album/video NFO or artwork fallback data. Artist NFO album lists read canonical `Albums`; album NFOs resolve MBIDs, selected releases, reviews, artwork context, and tracks through `ProviderItems`, `ReleaseGroupSlots`, `AlbumReleases`, and `Tracks`; video NFOs resolve artist/album MBIDs through video `ProviderItems` + canonical `Recordings`.
- **Lyric sharing now resolves through canonical provider items:** `lyric-service` no longer falls back to `ProviderMedia`/`ProviderAlbums` when sharing cached lyrics between stereo/spatial counterparts. It resolves provider track items through `ProviderItems`, `Tracks`, and `Recordings`, then matches cached lyric files by provider id, track MBID, or recording MBID.
- **Rename sidecar replication now follows canonical identity:** `rename-track-file-service` no longer joins separated-root sidecar replication through `ProviderAlbums`/`ProviderMedia` titles. Album sidecars match by canonical release group via album `ProviderItems`, lyrics match by canonical track/recording identity, and direct sidecar rename applies now carry provider/canonical fields consistently.
- **Audio tag context is canonical/provider-item first:** retag previews and target tag construction now hydrate title/date/track count/MBIDs, MusicBrainz artist credits, provider URLs, explicit flags, and provider UPC fallback from `TrackFiles` canonical identity plus `ProviderItems`/`AlbumArtists`/`Recordings`. Legacy provider tag data remains as a compatibility fallback and MB/AcoustID enrichment still writes back to legacy provider tables until the Phase 3 write-path cutover.
- **Upgrader scan and ledger are canonical/provider-item first:** `CheckUpgrades` now reads installed files from `TrackFiles` canonical/provider identity plus `ProviderItems`, not `ProviderMedia`/`ProviderAlbums`. Canonical-only audio and video files can queue upgrade downloads with zero legacy provider rows, and schema v27 re-keys `upgrade_queue` to provider resource identity (`provider`/`entity_type`/`provider_id`) while leaving nullable legacy shadow ids for transition cleanup.
- **Organizer exact track import helper now stays on canonical/provider items:** the canonical album import path resolves exact provider track ids from `ProviderItems.match_evidence` and canonical `Tracks`, not a `ProviderMedia` fallback join. Broader organizer legacy album/video fallback and write paths remain for a later cutover.
- **File-path computation (`computeExpectedPath`) is now canonical-only for audio:** album and track naming context resolve from `Albums`/`AlbumReleases`/`Tracks`/`Recordings` (via `getCanonicalAlbumMetadata`/`getCanonicalTrackMetadata`/`resolveCanonicalTrackPosition`) instead of falling back to `ProviderAlbums`/`ProviderMedia`. Removed the now-dead `resolveNamingAlbumId` legacy helper. Dependent rename/move/import-finalize tests migrated to seed the canonical graph + `ProviderItems` (legacy provider rows kept only to satisfy the transitional `TrackFiles` FK until Phase 5).
- **Unmonitored-file pruning is now canonical:** `LibraryFilesService.pruneUnmonitoredFiles` selects delete candidates from canonical monitored state (`ReleaseGroupSlots` for audio by release group + library slot; `Recordings` for videos, via `canonical_recording_mbid` or `ProviderItems.recording_id` for mbid-less provider videos) instead of `ProviderMedia.monitored`/`ProviderAlbums.monitored`. Files are pruned only when they have a canonical anchor and none of their anchors are monitored or user-locked; files with no canonical anchor are never auto-deleted. Removed the legacy repositories (`AlbumRepository`/`MediaRepository`/`ArtistRepository`, dead code).
- **DB alignment Phase 3 supplement-field homing has started:** schema v24 adds canonical homes for provider supplements (`Albums.cover_image_id`/`vibrant_color`/`video_cover`/`popularity`/review fields, `AlbumReleases.copyright`, `Recordings.copyright`/`popularity`/`credits`). `refresh-album-service` now mirrors album, release, and track supplements there while preserving the legacy compatibility writes, and NFO/audio-tag fallbacks read those canonical values first.
- **Provider UPC/ISRC stays provider-scoped:** provider UPC/barcode and ISRC are now treated as matching evidence, not catalog supplements. `refresh-album-service` no longer copies provider UPC into `AlbumReleases.barcode`; provider UPC/ISRC stay on `ProviderItems.upc`/`ProviderItems.isrc` while copyright, popularity, replay gain, and similar allowed supplements can still home onto catalog rows.
- **Stereo/Atmos slot selection preserves separate release identity:** provider slot matching now gates tracklist coverage by the candidate's compatible MusicBrainz release MBIDs, so a stereo offer cannot satisfy an Atmos release just because titles and positions match. This preserves different stereo vs Dolby Atmos UPC/barcode and recording/ISRC evidence through separate `ReleaseGroupSlots.selected_release_mbid` values.
- **Atmos-only provider albums can fill both audio slots:** when a provider has only a Dolby Atmos offer for a MusicBrainz release group, slot selection links that offer to both the spatial and stereo slots. If a separate stereo offer exists, stereo still prefers the distinct stereo provider release.
- **`DownloadMissingForce` now only queues the missing-download pass:** the obsolete provider-media skip-flag reset branch was removed because the current schema no longer has those legacy skip columns.
- **Runtime monitor-gap repair is now canonical:** housekeeping repairs installed audio files into unlocked `ReleaseGroupSlots` and installed videos into unlocked `Recordings`, including mbid-less provider videos through `ProviderItems.recording_id`, instead of writing `ProviderMedia.monitored`/`ProviderAlbums.monitored`.
- **Dead legacy quality helpers removed:** `quality.ts` no longer exposes the unused `QualityService` methods that read `ProviderAlbums`/`ProviderMedia` and wrote `upgrade_queue`; active quality evaluation stays in `UpgradableSpecification` and `upgrader.ts`.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- **Monitoring-cycle downloads now wait for artist intake/curation work before the terminal missing-download pass.** The scheduled/manual cycle's terminal `DownloadMissing` was gated only on monitoring-cycle-tagged jobs and ignored in-flight per-artist intake work (`RefreshArtist`/`RescanFolders`/`CurateArtist`). On a fresh setup it could fire the moment the metadata refresh finished â€” before artist intake had curated any release-group slots â€” so it queued 0 downloads, then nothing retried until the next 24h boundary. The pre-download gate now also waits for all artist-workflow and library-rescan jobs to drain. Standalone artist add, scan, curation, and collaborator scanning still do not auto-download; downloads remain part of the explicit manual/scheduled monitoring cycle or download command.
- **Forced upgrade checks now actually force redownload evaluation.** Manual `CheckUpgrades`/queue-triggered forced runs now pass an enabled redownload profile into `UpgradableSpecification`; previously they skipped the top-level setting guard but still evaluated with `allowRedownloads=false` when `upgrade_existing_files` was disabled.

## [2.0.7] - 2026-06-18

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Artist artwork and basic info now hydrate immediately for hot-loaded or search-added MusicBrainz artists, instead of rendering a blank "needs scan" card.
- Album, track, and video search results now return resolvable artwork URLs (tracks resolve their album's art, videos resolve a canonical or provider thumbnail) instead of raw provider asset ids that never rendered.
- Album cards fall back to selected-provider artwork when MusicBrainz/Cover Art Archive has none, through a single shared resolver (no duplicate art-fetch paths, no temporary cross-matching).
- First-order collaborating artists now get a full canonical + provider-slot scan while staying unmonitored and uncurated (no snowball into their own collaborators).
- Artist page filter state persists per artist when navigating to an album and back.
- Detail-page loading skeletons align with the real layout (top spacing/header height).

### Changed
- Search stays local + MusicBrainz/Servarr Metadata Server only for artists/albums/tracks/videos â€” no provider live-search.
- Tracklist: clickable artist names (linking via the known MusicBrainz id), a Duration column and a Quality column, the volume separator hidden on single-volume releases, and refined play/stop controls.
- Background UltraBlur is generated small and blurred client-side (Plex-style), cutting the payload ~35x, and new pages now cross-fade in once decoded instead of snapping.
- Runtime Docker image slimmed via a yarn cache mount and node_modules pruning.

## [2.0.6] - 2026-06-17

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Download queue and tracklist quality pills now match the height of the media-type pill (the `QualityBadge` no longer forces its own height, so a small quality badge lines up exactly with a small `MediaTypeBadge`).
- Album page now shows a single quality pill when one provider release fills both the stereo and spatial library slots (the Atmos-fallback case), with a hover explaining it covers both libraries, instead of two identical Dolby Atmos pills.
- Album page split Download button no longer clips its hover shadow/lift; the whole control now lifts and shadows as one unit like the other action buttons.
- Atmos-only releases that fall back into the stereo slot now organize into `stereo-music` (not `spatial-music`), and `--dolby-atmos allow` is applied for stereo downloads so the fallback actually downloads.
- Eliminated the concurrent stereo+spatial download race that caused `ENOENT â€¦ rename` import failures: each download job now uses its own `job_<id>` workspace, so jobs can't wipe each other's files.
- Resolved "ghost" queue items that lingered as active after a job completed until a manual page reload.
- Removed the constant GPU load from the background: the full-viewport `backdrop-filter` (re-sampled on every repaint) was replaced with a static `filter` baked onto the cached gradient image.
- Reduced the visible grain/texture on the background by dialing the gradient dither way down.

### Changed
- tiddl is now steered with a clean split: `config.toml` holds only global settings (video quality, threads, metadata embedding, templates, â€¦) while per-job values (download/scan path, track-quality cap, Dolby Atmos mode, video filter) are passed as CLI args. This removes the previous config/args duplication.
- Removed a stale Playwright smoke test for the `/search` route that was dropped in 2.0.4 (search now lives in the nav bar), fixing CI.

## [2.0.5] - 2026-06-17

### Added
- Added List view mode for the global library and artist discography pages, using DataGrids for dense layout.
- Added "Fetch-on-click" functionality for collaborating artists; clicking an unknown collaborating artist now automatically fetches their basic info from MusicBrainz and queues a full discography scan instead of landing on a 404 page.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed an inconsistency in the download queue UI where the media type pill was smaller than the quality pill. Both are now consistently sized as small pills.

## [2.0.4] - 2026-06-17

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Album imports now resolve exact provider track IDs to their linked MusicBrainz tracks instead of allowing one provider row to join every track on the release. This fixes single-file and partial album downloads being named/tagged as track 01 while containing a later album track, across stereo and Atmos imports.
- Added a regression test for the exact provider-ID canonical import path.

### Changed
- The library page now relies on the persistent nav search and no longer has a duplicate local search box or add-artist action.
- Mobile navigation now uses the same button order as desktop, keeps search in the top row, hides the wordmark, enlarges the app icon, and keeps the queue badge inside the dashboard button.
- Search results use a clearer primary add/monitor action so adding artists from the global search surface is easier on mobile.

## [2.0.3] - 2026-06-17

### Changed
- docs: add Lidarr schema audit + alignment, DB migration, and threading plans
- fix(ui): consolidate card styles, rebalance spacing, align loading skeletons to real UI
- refactor(api): consolidate routes under /api/v1 and adopt Lidarr-aligned job execution
- perf(db): fix event-loop-blocking queries on large libraries
- fix(ui): unify card glassmorphism + enlarge mobile album cover
- fix(ui): nudge mobile page edge padding back up to SNudge
- fix(ui): add vertical breathing room to mobile tracklist rows
- fix(ui): tighten mobile tracklist spacing instead of stacking pills
- refactor(ui): rebuild tracklist on Fluent UI Table
- fix(ui): tighten tracklist sizing and bio/review spacing
- feat(ui): rework tracklist â€” hover-play, artist always, compact right cluster
- fix(ui): tighten mobile artist nameâ†”bio spacing
- feat(ui): theme-aware quality/provider pills + revert header order
- feat(ui): album header row swap, declutter cards, auth page polish
- fix(import): ffprobe duration fallback for unmapped Atmos/MP4 files
- fix(ui): auth page scrolls; welcome header stays one line
- fix(api): resolve blank artist-credit ids so tracklist artists link
- fix(ui): mobile badge layout â€” own lines, card stacking, smaller card pills
- fix(ui): white-on-black provider chip, consistent badge size & order
- fix(ui): theme-aware provider marks everywhere (settings + auth too)
- fix(ui): 24px badges, center the header badge block
- feat(ui): unified provider pill + quality badges, horizontal Atmos logo
- fix(ui): tighten provider pill size, space tracklist quality badges
- fix(ui): theme-aware provider pill, concentric radii

## [2.0.2] - 2026-06-13

### Changed
- **Unified track matching**: curation, the album page, and playback now score MusicBrainzâ†”provider track matches through one shared matcher (recording-MBID / ISRC exact â†’ position+title+duration structural â†’ title-dominant fallback), so the three paths can no longer disagree. Fixes albums showing "no tracks matched / available" while the same release downloaded fine elsewhere (e.g. Bad Blood now reads 33/33).
- **Verified status for full-coverage editions**: a release group whose provider release fully covers an "â€¦ EP" / "â€¦ X" style title-expansion now reads **verified** instead of being capped at "probable" (e.g. Goosebumps EP).
- **Combined provider + quality pill**: the album header shows one chip per filled slot â€” a provider mark fused with its quality badge (e.g. TIDAL Â· 24-BIT, TIDAL Â· Atmos). With multiple providers this makes it obvious where each version came from; match confidence, combined-release count, and the selected MusicBrainz edition moved into the hover tooltip. A small corner dot flags only probable/ambiguous matches.
- **Spatial-only albums** now read **"Dolby Atmos only"** in the header when the provider has no stereo release, presenting correctly instead of as a missing stereo match. (No empty stereo download was ever queued â€” Atmos candidates already route to the spatial slot.)
- **TIDAL plugin files consolidated** under `config/providers/tidal/` (`.tiddl/` beside the token), with a one-time migration of a pre-2.0.2 `config/.tiddl`. Our app owns token refresh and writes the derived tiddl `auth.json`, so the app and `tiddl` no longer contend over the token. `TIDDL_PATH` now points at `config/providers/tidal/.tiddl`.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- **Badge squishing**: quality badges held their intrinsic width (`flex-shrink: 0`, no-wrap), so labels no longer spill outside the rounded body when a row gets tight â€” album header, media cards, and the dashboard alike.
- **Single-track organizer collision**: a track that was also released as a standalone single embeds `trackNumber: 1`; the organizer only overrides album position with that embedded number when the candidate's title also matches, so track 13 no longer maps onto position 1.
- **Artwork source consistency**: artist-page album cards now prefer the same persisted canonical (Cover Art Archive) cover the album page resolves, instead of falling through to provider art whenever the cached data blob lacked an image. (Backfilling canonical art for never-viewed release groups is tracked for 2.0.3.)
- The misleading "Add Another Provider" button (it re-ran the already-connected TIDAL flow and bounced to the library) is replaced by a roadmap hint until the universal provider-onboarding flow lands.

## [2.0.1] - 2026-06-12

### Added
- **HLS audio previews**: provider previews now stream over HLS (generated VOD playlist + per-segment proxy), so lossless DASH-backed tracks start instantly and seek anywhere without the server materializing the whole file first. The player falls back to the buffered proxy automatically for progressive-only sources.
- **Provider-match visibility**: album pages show per-slot match badges (matched / probable / ambiguous / not available) with the provider release and selected MusicBrainz edition, and "Other releases" labels the selected edition.
- **Plex extras naming for music videos**: video files and their thumbnail/NFO sidecars get a type suffix (`-video`, `-lyrics`, `-live`, `-concert`, `-behindthescenes`, `-interview`) classified from the provider title, in both separated and inline layouts.
- An "Add Provider" empty state and "Add Another Provider" action in the provider settings section.

### Changed
- **Most-extensive-edition selection**: coverage targets are ordered by tracklist size and track matching understands MusicBrainz parenthetical bonus-track qualifiers ("Haunt (demo)" vs the provider's plain "Haunt"), so anniversary/deluxe editions are selected when the provider carries them (Bastille's Bad Blood now selects the 33-track Bad Blood X).
- **Lidarr-style upgrade semantics**: lowering the audio quality never queues automatic re-downloads (existing better files are kept), and the configured quality now caps download quality for stereo tracks.
- **One video per song**: duplicate provider videos (official/lyric/live re-uploads) are grouped by song and only the best one is queued, preferring official videos.
- Credit-only collaborator artists get a basic metadata refresh instead of a full provider catalog/video sweep, and hydrate once instead of on every parent refresh.
- Page ambience (UltraBlur background + accent) persists across navigation and on dashboard/settings, cross-fading between artworks instead of snapping through the neutral default.
- The Docker image is ~40% smaller (2.31GB â†’ ~1.4GB): runtime installs only the API workspace dependencies, and git plus repo-setup tools are no longer shipped.
- Naming examples render with consistent separators and real Bastille/MusicBrainz sample data, and the token help now documents recording/media/provider-video ids and album tokens for video templates.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Importing one slot of a release group no longer deletes the other slot's file: stereo FLAC and Atmos M4A of the same release now coexist instead of ping-pong replacing each other.
- Music video imports failed on a phantom `ProviderMedia.monitor` column; video downloads now import with thumbnail and NFO.
- Videoâ†”track matching never linked anything because it filtered audio recordings by an always-empty `artist_mbid` column; candidates now resolve through release groups (Men I Trust: 0/13 â†’ 13/13 videos linked), giving inline video placement real anchors.
- Merging library roots no longer strands artist/album sidecars in unresolvable rename conflicts â€” same-scope duplicates are merged automatically.
- Album pages derive the accent color from cover art like artist/video pages, so seekbars and brand UI no longer stay default orange.
- Artist images load in dev (`/MediaCoverProxy` proxy), artist-page album cards prefer canonical Cover Art Archive artwork over provider art, and `docker-compose.yml` no longer points `TIDDL_BIN` at the removed tidal-dl-ng.
- Restored authentication on the video preview sign endpoint and fixed TIDAL video playback URLs (countryCode + HTML-entity unescaping in DASH manifests).

## [2.0.0] - 2026-06-11

### Added
- Provider-match visibility in the UI: album pages show a per-slot TIDAL match badge (matched / probable / ambiguous / not available) with the provider release and selected MusicBrainz edition in the tooltip, and the "Other releases" list labels the selected edition.
- tiddl integration test coverage (auth file shape, quality mapping, environment pinning) and regression tests for edition-aware release matching.

### Changed
- **Single download backend:** all TIDAL downloads (stereo, Dolby Atmos, music videos) now run through tiddl. OrpheusDL and tidal-dl-ng have been removed, together with their runtime setup, token sync paths, and health checks. The Docker image installs tiddl and pins `TIDDL_PATH=/config/.tiddl`.
- **One login:** the in-app TIDAL device login is synced straight into tiddl (`auth.json` in the exact shape tiddl expects, plus matching OAuth client credentials via `TIDDL_AUTH`), so downloads work immediately after connecting your account â€” no separate downloader authentication.
- **Edition-aware matching:** provider albums are validated against the tracklist of every release in a MusicBrainz release group (representative edition first, then by tracklist size). The slot records the edition that the chosen provider album actually covers, so a standard edition on TIDAL no longer shows as "unavailable" just because MusicBrainz's largest release is a deluxe, and the stored release MBID always describes the content that gets downloaded.
- Documentation and agent guidance consolidated: one `AGENTS.md` at the repository root, refreshed `ARCHITECTURE.md`/`CURATION_DEDUPLICATION.md`/`ROADMAP.md`, and removal of ~30 stale agent-session documents, RFCs, and instruction files.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Album imports failed for every download: the organizer referenced a never-created `MediaCovers` table and a non-existent `AlbumReleases.primary_type` column. Canonical artwork now resolves through the existing album-artwork cache.
- `api/src/services/config` (18 source files) was never committed because the runtime-state ignore patterns (`config/`, `downloads/`, `library/`) were unanchored; fresh clones could not compile and CI failed on every run. Patterns are now anchored to the repository root.
- TIDAL's `HIGH` quality tag (320 kbps AAC) was conflated with tiddl's `high` tier (16-bit FLAC); config values now pass through verbatim and provider tags are mapped explicitly.
- Combined slot selections (`id1;id2`) were passed to the downloader as a single URL; they now download sequentially into the same workspace with aggregated progress.
- Hardcoded album-specific words were removed from the release-group matcher's edition-suffix heuristic.
- Vite dev proxy: use the IPv4 loopback (Node 17+ resolves `localhost` to `::1` while the API listens on IPv4) and ignore a `PORT` value that points at the dev server itself.

## [1.2.6] - 2026-04-28

### Changed
- Stabilized the Docker runtime and health checks so `/config`, `/downloads`, `/library/music`, `/library/atmos`, and `/library/videos` are created writable for UID/GID 568 and startup preflight failures roll up into the top-level health status.
- Moved metadata output to NFO-only sidecars: artist biographies and album reviews are embedded in Jellyfin/Plex-compatible NFO files, and new `bio.txt`/`review.txt` generation has been removed.
- Made MusicBrainz identity first-class across scans/imports with persisted identity status, release/release-group IDs, track MBIDs, and MusicBrainz release-group type data driving album/module classification when available.
- Reworked naming around Lidarr-style tokens, backend-owned validation/previews, MBID-safe artist folders (`{artistName} {mbid-{artistMbId}}`), TRaSH-style nested identifiers, and cursor-aware token editing in Settings.
- Repaired durable queue visibility so pending, processing, importing, and recoverable failed jobs survive reloads and share one backend contract for retry/delete/reorder/progress behavior.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.
- Fixed the e2e managed-server harness for WSL/IPv6 localhost behavior and updated stale navigation assertions for empty-library roots.
- Excluded `.ref_*` reference repositories from git/docker contexts so local reference checkouts cannot leak into release images.

## [1.2.5] - 2026-04-22

### Changed
- Aligned artist path rebuild/move flow more closely with Lidarr by introducing `ArtistPathBuilder` and keeping artist path changes on the explicit `MoveArtistService` path.
- Organizer and audio-tag MBID enrichment now reapply artist folder naming through the move workflow when a legacy generated folder should be rebuilt with `{artistMbId}`.
- Search submissions now hydrate the dedicated search page correctly, and naming settings flush before rename preview/apply so library rename actions do not run against stale templates.

## [1.2.2] - 2026-04-11

### Changed
- Auth bootstrap now follows the *arr model more closely: app auth gates shell access, TIDAL provider auth no longer blocks the local library shell, and admin-session failures no longer fail open.
- Artist folder handling is closer to Lidarr: generated artist paths now avoid parent/child collisions, `MoveArtist` performs a real folder move with rollback, and tracked file rows are rebased after successful folder moves.
- Library scan reliability improved by recalculating download-state invalidation on orphan cleanup and by disabling the top-level prebuilt root index when nested artist-folder templates are in use.
- Loading and settings UX were tightened with branded boot loading, more faithful skeletons, and clearer separation between `Disconnect TIDAL` and Discogenius `Sign out`.

## [1.2.1] - 2026-03-30

### Changed

- Dashboard header actions now stay inline with the title on desktop while mobile keeps a capped action row with overflow.
- Queue section headers now use Fluent subheader typography with improved spacing, and active download metadata stays stacked on mobile to avoid squeezed badges.
- Queue selection controls moved inline with the `Active` header for a simpler Lidarr-style workflow.
- Multi-selection queue moves now batch refreshes so moving several items feels faster and steadier.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.

- Existing databases can now upgrade cleanly to the current schema because migrations run before indexes that depend on migration-added columns like `job_queue.queue_order`.
- Queue drag handles and delete actions now apply consistently to the whole selected set instead of only the row you happened to grab.

## [1.2.0] - 2026-03-30

### Added

- Lidarr-aligned audio tag write policy (`WriteAudioTagsPolicy`: `no`, `new_files`, `all_files`) and tag scrubbing (`scrub_audio_tags`) for clean metadata rewrites.
- `removeAllTags()` utility for stripping all existing metadata before tag writes (Lidarr's `ScrubAudioTags` equivalent).
- Structured import rejection types (`ImportRejection` with `permanent`/`temporary` classification) for smarter import decision tracking.
- Automatic job history pruning: finished queue jobs older than 1 day are cleaned during housekeeping (aligned with Lidarr's `CommandRepository.Trim()`).
- Database batch operation helpers (`batchRun`, `batchDelete`) for efficient bulk SQL transactions.
- `GET /api/queue/history` endpoint for dedicated queue history surface.
- Real `HealthCheck` diagnostics across runtime state, writable paths, tool availability, and downloader capabilities.
- Browser playback fallback chain: BTS/progressive preferred, DASH segment streaming as fallback.
- Dolby Atmos browser streaming path for web playback of downloaded Atmos audio.
- Two-column desktop queue layout: active queue and history side-by-side at â‰¥960px.
- Mobile infinite scroll for both active queue and history lists.
- Bulk queue reorder: per-row reorder buttons apply to entire selection when multiple items are selected.

### Changed

- `/api/activity` is now the canonical paginated/filterable activity feed; `/api/status` is summary-only. Removed `/api/status/tasks`.
- Queue SSE/download events now include `quality` metadata with grace-window reconciliation to prevent flicker.
- Album/track organization, scanner metadata writes, playlist imports, and manual import now use transaction batching instead of per-row auto-commits.
- Manual import apply service rewritten to Lidarr-style two-phase collect-then-commit pattern.
- Artist page release modules ordered: Albums â†’ EPs â†’ Singles â†’ Live â†’ Compilations â†’ Soundtracks â†’ Demos â†’ Remixes â†’ Appears On.
- Deprecated `write_audio_metadata` boolean in favor of `write_audio_tags_policy` enum.
- Adopted pure SSE event-driven updates (Tidarr-style); removed all fallback polling intervals.
- Queue item layout uses stacked title/artist/badge rows for pending items; active/importing items retain inline layout.
- Queue reorder icons updated to `ArrowUpload`/`ArrowDownload` for move-to-top/bottom.
- Error display icons use Fluent `ErrorCircle48Color` for richer visual feedback.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.

- Removed debug `console.log` calls from SSE event stream lifecycle.
- ArtistPage module sections now use stable React keys instead of array indices.
- Dashboard activity/status refresh uses stale-data non-blocking semantics with explicit empty/error states.
- Clicking a queue item in selection mode now toggles selection instead of navigating to the album page.

## [1.1.0] - 2026-03-22

### Added

- Lidarr-style named naming variables with clean/the/clean+the variants and quality metadata tokens (`quality`, `codec`, `bitrate`, `sampleRate`, `bitDepth`, `channels`).
- New backend refresh policy helpers and expanded scheduler command surface introduced in this cycle.

### Changed

- Refactored naming token resolution to be cleaner and less redundant while preserving legacy compatibility where practical.
- Updated default configuration values to match current Discogenius runtime preferences (monitoring, quality, metadata, and naming defaults).
- Aligned Settings fallback monitoring defaults with backend defaults.

### Fixed
- MediaCover cache preference checks resolve the config directory from the
  environment at call time (fixes CI flake when test files override
  `DISCOGENIUS_CONFIG_DIR` after module load). API test runner retries once
  on known Node test-runner clone deserialization failures.

- Startup download-processor recovery no longer relies on a nonexistent `job_queue.title` column; recovery now works with the durable queue schema.
- Release preparation metadata updated for app/api package versions to `1.1.0`.

## [1.0.10] - 2026-03-21

### Added

- **Phase 1 Scheduler Commands**: Added 8 manually-triggerable non-download job types: `RefreshAllMonitored`, `DownloadMissingForce`, `RescanAllRoots`, `HealthCheck`, `CompactDatabase`, `CleanupTempFiles`, `UpdateLibraryMetadata`, `ConfigPrune`. All commands are accessible via POST `/api/command` with case-insensitive JSON body `{ "name": "CommandName" }`. Each command includes proper payload typing, command exclusivity rules, scheduler handlers with job progress tracking, and REST route integration.

### Changed

- Updated [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) with Phase 1 command summary table, grouping manually-triggerable commands and legacy orchestration commands separately.
- Updated the architecture workplan to mark Phase 1 complete and define Phase 2 scope (UI dashboard exposure and periodic scheduling configuration).

## [1.0.9] - 2026-03-21

### Changed

- Frontend improvements: README restructured and simplified, activity badges cleaned, responsive UI fixes.

## [1.0.8] - 2026-03-21

### Changed

- Release preparation and maintenance updates.

## [1.0.7] - 2026-03-21

### Changed

- Aligned agent customization with GitHub agent documentation by adding a repository-level `AGENTS.md` and synchronizing guidance across `.github` instruction files.
- Updated custom agent governance to explicitly validate frontmatter/handoff/tool compatibility against GitHub custom-instruction support and precedence rules.
- Added agent-focused documentation set in `docs/` for pattern discovery, quick reference, and architecture-aligned implementation guidance.
- Consolidated frontend utility patterns for monitoring state, status badges, and infinite-scroll behavior to reduce duplicate implementations and improve consistency.

## [1.0.6] - 2026-03-21

### Changed

- **Performance & Scaling**: Optimized backend for massive libraries (millions of tracks) by eliminating SQLite FILESORT bottlenecks in track/video queries.
- **Event-Driven Queue**: Removed background polling loop in download processor; queue is now purely event-driven (triggered on startup, item addition, and completion).
- **Job Queue Resilience**: Added proper job recovery on container restartâ€”interrupted jobs transition from `processing` to `pending` automatically.
- **SSE Stability**: Added 30-second keep-alive heartbeats to SSE connections to prevent proxy/load-balancer timeouts.
- **Queue Performance**: Fixed job queue polling with native column sorting instead of CASE expressions; added `idx_jobs_poll` index for rapid pending-job selection.
- **UI Virtualization**: Refactored QueueTab with `@tanstack/react-virtual` to handle massive queues without DOM node explosion.
- **Pagination**: Implemented infinite-scroll pagination for Tracks and Videos tabs to prevent memory exhaustion with large libraries.
- **Frontend Icons & Branding**: Updated theme color to Discogenius orange (#fc7134), refreshed app icons and splash screens.
- **Async File Operations**: Converted synchronous filesystem calls to async equivalents in hot paths (import-discovery, import-service, download-processor).
- **UI Consistency**: Unified empty states across Dashboard, Library, Tracks, and Videos using the shared EmptyState component.

## [1.0.5] - 2026-03-20

### Changed

- Added current-versus-latest release status to Settings > About, including release-note links and Docker/NAS update guidance.
- Added release metadata contracts and tests so the frontend and API treat update-status payloads as typed data instead of ad hoc JSON.
- Made the auth screen a true standalone viewport-fit page so it no longer scrolls just enough to hide the theme toggles.
- Hardened the container entrypoint to fail fast with clearer diagnostics when `/config` or SQLite sidecar files are not writable on NAS deployments.
- Updated Docker documentation and compose examples to explain why pinned tags are more reliable than `latest` on platforms that cache images aggressively.

## [1.0.4] - 2026-03-19

### Changed

- Fixed the initial TIDAL auth popup so the first click opens the real device-login URL instead of `about:blank`.
- Added auth-flow regression coverage and refreshed stale dashboard, search, library, and manual-import E2E fixtures so the full suite runs green in mock-provider mode.
- Shared the remaining queue/status/list contracts across the app and API, and stabilized the PWA/service-worker path.
- Documented the provider/backend abstraction RFC and updated GitHub workflows/release-note generation for cleaner Node 24-compatible releases.

## [1.0.3] - 2026-03-19

### Changed

- Docker images now honor `PUID` and `PGID` through the container entrypoint instead of requiring a matching `user:` override.
- Orpheus runtime state now lives under `/config/runtime`, removing the need for a separate writable `/app/.runtime` mount on NAS deployments.
- Updated Docker examples and documentation to show the supported `PUID`, `PGID`, and `TZ` environment variables with `Etc/UTC` as the default timezone.

## [1.0.2] - 2026-03-19

### Changed

- Validate config and media update payloads.
- Add deterministic provider auth modes.
- Add shared config and media contracts.

## [1.0.1] - 2026-03-19

### Changed

- Reset database schema versioning to an independent integer baseline starting at `1`.
- Added regression coverage for schema baseline normalization and migration provenance.
- Fixed the Windows release-preparation helper and added truthful PR CI gates.

## [1.0.0] - 2026-03-16

### Changed

- Initial public release.
