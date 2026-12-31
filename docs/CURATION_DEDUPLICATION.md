# Curation and discography deduplication

MusicBrainz is identity. Providers are availability. Each library (stereo, spatial, video by default) has its own wanted set. There are no stereo/spatial/video *slots* on a release group.

## Authorities

- MusicBrainz defines artists, release groups, releases, media, tracks, and recordings.
- Providers define offers. `ProviderItems` is the offer cache. There is no second provider catalog.
- `ProviderArtistMatches`, `ProviderEditionMatches`, `ProviderTrackMatches`, and `ProviderVideoMatches` are the only provider-to-canonical edges. There is no `ProviderItemMatches`.
- `LibraryAlbums` / `LibraryEditions` / `LibraryVideos` are wanted-in-this-library. Row existence is the statement. Unmonitoring an album or video deletes the row.
- `AcquisitionPlanSources` and `AcquisitionPlanTracks` persist how this library will acquire this edition. Plans do not invent identity.

## Libraries, not slots

Stereo, spatial, and video are library roots. Spatial never fills stereo. A video can be selected in Video and absent from an audio library. That cannot live on the catalog row.

Wanted work is `LibraryAlbums` (the release group). Coverage is `LibraryEditions` (the releases you actually hold). Curation picks a representative edition and adds a supplemental only when it contributes recordings the representative cannot deliver. Unmonitored catalog editions never become folders.

Two recordings are the same music (one coverage unit, `coverage-identity.ts`) when MusicBrainz says so by id or ISRC, or when the title, artist and version agree and the lengths do too. On two editions of one album the length may differ up to 12%, for fades and pressings ("Skateaway" 6:40 and 6:19). A recording without a length joins the only other one of that name. Live, acoustic, remix, demo, instrumental and similar versions are always their own music; Atmos and 5.1 mixes are not. A word counts only where it names a version: "Song (live)" and "Song live from X", not "Who Wants to Live Forever". What MusicBrainz writes in the comment counts as much as the title:

- **Concerts.** Another date, show or hall is another performance. A comment with only a concert's date ("1974-02-11, evening show: Oakland") is a live version.
- **Remasters and new mixes.** A remaster and "original stereo studio mix" are the song. "2017 stereo remix" is a new mix, so another version. Of two remixes or edits, every word of the remixer's name counts.
- **Mono and stereo** are two versions when MusicBrainz names both for that song; a recording that says neither is then the stereo one. Where it only ever says "mono" (Elvis Presley's first records), nothing is split.
- **Named versions** ("Buddha version"), takes, vocals only, backing tracks and rehearsals are their own music.
- **Rerecorded.** One track that says so is enough, also when other editions leave it out.
- **Compilations.** MusicBrainz has a recording of its own for nearly every compilation a hit was put on. One that is found only there, says nothing about its version, and is within 5% in length is the song of the artist's own release (or, without one, of the most common compilation). Concerts, sessions and compilations of those are left out of this.
- **One place on an album.** Two recordings with one title at the same disc and track number of two editions are one song within 25% in length: the catalogue has a wrong length there more often than another version. Within the usual length, "Wild Ones" and "The Wild Ones" are too.
- **Artists.** Another artist's recording of the same title is another song. "Miles Davis" and "Miles Davis Quintet" are one here, and so is a recording of exactly the same length that a mix album credits to the DJ.

Deciding about files is stricter (`unsureIsDifferent`): an unknown length, a mono recording without a stereo twin, or another credited artist is then different music, so the file stays. The rules for compilations and for one place on an album do hold there (`sameSongAcrossReleases`), or curation would leave a compilation of which half the files stay. They do not hold when a hole in an album is filled from another recording.

With `skip_single_versions` on, a shorter version that is only on a single counts as the song on the album. Curation and file cleanup both use it: with Remove unmonitored files on, the single goes when the album has the song.

## Runtime

1. Add/search resolves a MusicBrainz artist. Catalog facts land on `ArtistMetadata`. Membership is `LibraryArtists` only after add (schema 46).
2. Refresh syncs release groups into `Albums`, releases into `AlbumEditions`, plus tracks, recordings, and relations. A MusicBrainz recording redirect re-keys video artwork onto the surviving recording in that edition write. An obsolete track detaches or re-points `LibraryVideos` instead of failing the artist. Owned audio `TrackFiles` and a live download/import snapshot still fail closed.
3. Providers supply edition offers. Typed matchers write edges.
4. Curation applies type/redundancy policy per library and writes `LibraryAlbums` / `LibraryEditions`.
5. Acquisition planning fits accepted sources onto each selected edition (`acquisition-plan-optimizer.ts`).
6. Download Missing queues incomplete plan assignments for that library.
7. Import writes `TrackFiles` and tags from canonical identity.

## Matching

Score provider albums against candidate MusicBrainz *releases* for the artist, not against a provider-invented release group. Evidence order: MB external links, UPC/ISRC, then title/version/date/type/shape. Online Servarr catalog often lacks ISRC/UPC; local-MB fills them. `provider-release-group-matcher.ts` still has a release-group-shaped entry point. Composite coverage belongs in acquisition plans, not in a generic match graph. A plan may combine several editions from one provider; cross-provider composites are unsupported.

Track matches store `matcher_version`. That stamp is a cache generation, not a veto: an automatic edge from an older matcher stays an acquisition candidate and a download fallback until a local replay rewrites it. A manual edge stays. Matcher version 5 accepts a provider item for none of the canonical tracks when the stored rows offer that item for more than one of them, including when every slot shares a title and a runtime inside the 10s grace. A duplicate listing of one track still matches. Two distinct provider items that share a title or an ISRC still match both slots. The planner (version 5) applies that rule to the candidate rows and still assigns one provider item to one track. A stored plan that names the same provider item for two tracks, or whose edition still accepts that item for another track, is blocked at download evaluation (`ambiguous_offer`) before any bytes are fetched. An older matcher version is not `offer_refresh_required`. After listen, a background pass replays stale automatic matches from stored provider rows, pending downloads first. Each release commits in its own write-gate transaction. A plan owned by a running download defers that release until the download releases it; the rest of the batch commits, and the deferred release is not dropped for the process lifetime. When the automatic assignments are unchanged, the replay stamps the new matcher version and the plan's policy hash and does not rebuild the plan. `matcher_version` stays in that hash. The priority join (editions that still owe a file) is read once per process. Artist refresh uses the same local replay and defers the same way, one release at a time. Neither calls the provider. A per-track fallback inside an album download stays on the command provider; a whole-album fallback switches the provider and remaps every offer.

A karaoke, tribute or cover version by somebody else never stands in for the real song. `isDerivativeProviderRelease` compares the provider's title, version, artist credit and label with the edition: an artist's own karaoke album, or a tribute the artist made to someone else, is matched like any other release. Release-group scoring and the match per edition refuse the others; a manual decision is still stored. A classical album is refused when the service names its composer with other performers: MusicBrainz credits the album to "composer; performers" and the recordings to the performers alone. Stored automatic matches that the rule refuses now, for example since a refresh brought the performers, are dropped at the daily housekeeping by the local replay. On-disk files from refused sources are not deleted.

One provider item accepted for the same recording on two editions is the edition being imported, not an ambiguous provenance. Contexts that name different recordings still refuse. A hybrid or YouTube import that organizes only some offered tracks completes with a warning. Each missing offer is recorded (position, title, `provider:id`, cause) and only those tracks stay wanted. The path-length cause is out of scope.

Provider album art, and the provider album id shown for a release group, are used only when the provider item is that edition: the plan is `single_source`, or the match relation is `exact` or `source_superset`. An `overlap` or `source_subset` donor, including one matched onto this edition, is not the cover and is not the album's provider id. Cover Art Archive is the fallback.

## Following an artist

`LibraryArtists.policy` says what the app does by itself for an artist in the library:

- **All releases** (`all`): everything the filters pass.
- **Only new releases** (`new`): what came out since the artist was added, next to what is there.
- **Not monitored** (`none`): nothing is added, searched, upgraded, curated away or cleaned up. Albums and files stay, also with Remove unmonitored files on. An album the user chooses is still fetched.

Unmonitoring an artist is therefore never a way to delete music. "Remove from library" is: it takes the artist out with every album and video that is only there because of them, and deletes the files only when asked. An album shared with another artist in the library stays. A followed playlist that downloads tracks brings those tracks, not the artist.

The artists page shows completeness with the states of Lidarr and Sonarr: green is complete and the artist has ended, teal is complete and active, coral misses music, amber misses music of an artist nobody follows. An album that is unmonitored because its songs are on other albums is marked Redundant.

## Automatic curation and user decisions

`enable_redundancy_filter` stays the config key. The settings label is Automatic curation. Default remains on, so existing installs do not change behaviour until someone turns it off.

Off is plain Lidarr. Adding an artist monitors one edition per release group inside the selected types and statuses. The app does not auto-unmonitor. Only a person or a type/status setting changes that. Selection, compilation gap-fill, empty-album pruning, and redundancy pruning all stay gated.

On, curation monitors the editions needed to cover the discography. Several editions of one release group are allowed. Only then does it auto-unmonitor a redundant edition.

A manual monitor, unmonitor, or edition pick sets `decision = 'user'` (`LibraryAlbums.locked = 1` for the album, `LibraryEditions.selection_mode = 'manual'` for that edition). Rows that were already locked migrate to `decision = 'user'`. User unmonitor deletes the monitored rows and writes `LibraryUserExclusions` (release group, or one edition). The next pass, in either mode, skips that exclusion, and compilation gap-fill does not treat those recordings as a hole to fill. Curation never overrides a user decision. An album the user chose keeps an edition whatever its release type, also when other albums hold the same recordings. Back to automatic clears the exclusion, sets `decision` back to `curation`, and recomputes. The album page shows who decided: "Unmonitored by curation: replaced by <edition>", "Waiting for replacement: N of M tracks covered", "Unmonitored by you", or "Chosen by you".

File ownership does not keep an edition. An edition that still has files stays monitored only when an accepted automatic track match is older than the current matcher, so a stale match cannot unmonitor it or delete its files. With Remove unmonitored files on, a user unmonitor deletes that album's files immediately. With the same setting, the files of followed artists follow curation at the end of every pass, after every import, and in the daily housekeeping (`unmonitored-file-policy.ts` decides, `unmonitored-file-settlement.ts` acts):

- The monitored edition has the same music, as good or better: the file is deleted.
- The monitored edition lacks it, or has a lesser copy: the file moves there, is renamed and retagged, and the lesser copy goes. Nothing is downloaded again because curation prefers another edition. "Lesser" follows the quality profile: a library that is content with lossless does not swap 16 bit for 24 bit.
- No monitored edition has it: the file stays.

"The same music" is the coverage unit curation itself uses, on the recording the provider track really delivers. The two used to differ: curation called an edition redundant that the clean-up then kept. A file of an album or edition the user removed never moves. Unmapped files, files not yet imported, and files of an edition with a stale automatic match are left alone. Every delete and move is logged with its reason.

Between editions with the same music, curation prefers the one a provider offers in the better quality (up to the cutoff of the profile), before medium, country and date.

**Which remaster.** MusicBrainz counts every remaster of a mix as one recording, so neither its data nor a popularity list per recording can tell remasters apart. The provider's loudness figures can: peak minus loudness (`replay_gain` and `peak` on `ProviderItems`, TIDAL only) shows how much a master was flattened to make it louder. Neither "newest" nor "oldest" is a rule that holds. Of two editions with the same music in the same quality, one that is at least 3 dB flatter than the other loses (`markFlattenedMasters`). Without figures nothing changes.

Once an edition is chosen, the plan takes the provider release that was matched to that edition; a release of another edition with the same recordings only fills in. Between releases that are equal after that, the less flattened one wins. On the library this was checked with (11,939 editions) no plan lost a track or a quality step, 515 got the release of their own edition and 52 a clearly less flattened master. Existing plans are kept until something else about them changes, and files that are there are not downloaded again for this.

The representative edition is the `LibraryEditions.representative` row (`selected_release_mbid`). Compilations are checked against the original discography first and keep only tracks no original release covers.

No `user_version` bump. `decision` on `LibraryAlbums` and `LibraryEditions`, plus `LibraryUserExclusions` and `LibraryCurationOutcomes`, are added in place (schema stays 46).

## What is chosen: the song decides what, the release decides where

The goal is every song that can be obtained once, with as few songs twice as possible.

1. **What is wanted.** The type filter removes release groups, as in Lidarr. "Live", "Remixes" and "Demos" also decide per song: with Live off, a unit of which all recordings are live is not wanted, so no compilation or single is kept for it, and an edition without a bonus concert is preferred.
2. **Where it comes from.** Albums first, then EPs and singles, in the original discography; one edition per album, and a second one only for songs that are nowhere else. What is still missing comes from compilations, chosen by the number of songs they bring (`ITS_SONGS`): two small albums win from a box of a hundred songs. On a compilation only the songs that credit the followed artist count, so one duet on somebody else's collection is not a reason to want the other twenty songs. An artist who is on the cover counts for all of it, except for the songs of somebody else on the cover: a box of an orchestra often credits only the composers, and a DJ mix is the work of who mixed it. A cover that names the artist while no track does stays complete. "As few albums as possible" counts releases instead (`ONE_EDITION`).
3. **Afterwards.** An extra edition or a compilation of which every song is on something else that is chosen goes. After that, so does a single or EP of which every song is on a compilation that has to stay. An album never goes for a compilation. An album also goes when all songs of the followed artist on it are on other chosen albums, and it would stay only for songs of somebody else who is followed too and already brings them in. Artists who share an album share the edition that has what both chose.

A song counts only when a service offers it. Files on disk of a song that no service offers any more do not make their edition chosen; they stay where they are.

Measured on 25 December 2026 on a copy of a library with 610 followed artists, stereo: 100 of the artists went from 46,701 to 42,196 tracks (compilations from 19,002 to 15,373). Removing unmonitored files after a pass over all 610 would delete 413 files, move 500 and leave 382 that are on no chosen edition.

Counting only the artist's own songs on a compilation, and dropping singles that a staying compilation repeats, then took all 610 artists from 23,145 to 22,039 editions and from 260,547 to 256,552 tracks. Of 16 of those artists every one of the 14,809 songs a service offers is still on a chosen edition.

## Type policy

Filter on the release group: album, EP, single, compilation, live, remix. Apply filters before solving coverage. Provider availability does not put a group in scope. A wanted album with no offer stays wanted and unavailable.

There is no album-level "monitor new tracks." Lidarr Album.Monitored is a boolean; Discogenius already has that as `LibraryAlbums` rows. Editions and plans decide coverage.

## Dedup

See "What is chosen" above for the choice between release groups, and `docs/MATCHING_SET_COVER_DESIGN.md` for the tracks within one edition.

## Queue

`DownloadMissing` reads acquisition plans for the library it was asked to fill. Files go to that library's root. A provider video is actionable only through an accepted `ProviderVideoMatches` edge onto a canonical `Recordings` row.

Outstanding work is in `docs/TASKS.md`.

## Which version a service delivers

The same recording is often on a service several times: 16-bit on the album,
24-bit on the single or on a later release. "Rehab" by Amy Winehouse is on TIDAL
five times under one ISRC, once in hi-res. An album may therefore take a track
from another release of the same service when MusicBrainz says it is the same
recording (see "composite" in the acquisition plan).

Measured on 24 December 2026 on a library of 610 followed artists, stereo only:

| Question | Result |
| --- | --- |
| Chosen tracks with an ISRC | 240,698 |
| The same service has that ISRC in a better quality | 2,043 (0.8%) |
| of which MusicBrainz calls the better one another recording | 1,806 |
| Chosen tracks of ten artists that are the best any connected service has | 3,814 of 3,971 (96%) |
| Chosen by place and length while the ISRC names a different version | 66, nearly all one version spelled in two ways |

Decisions:

- **An ISRC alone does not join two recordings.** It names a recording and not a
  master, and labels reuse it: the mono and the stereo "Pet Sounds" share codes.
  The 0.8% is the price of never putting the wrong version on an album.
- **One service per album stays.** Most of the remaining 4% is another service
  having hi-res. Mixing services inside an album mixes masters and loudness.
- **"Explicit" is a preference for a version, not a quality.** TIDAL has "Viva la
  Vida" with the label in CD quality and without it in hi-res, under different
  ISRCs. Settings > prefer explicit decides. For one ISRC under both labels the
  preference costs quality on a single track in the whole library.
