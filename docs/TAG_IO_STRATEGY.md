# Media tag I/O strategy

## Decision

Discogenius uses `node-taglib-sharp` as the primary in-process metadata writer
for the formats that have passed byte-preservation tests. MP4-family writes are
currently enabled only for `.m4a` and `.mp4`, and only for iTunes-style metadata
layouts. Files containing the ISO `mdta` `keys` atom stay on the Mutagen
compatibility path because `node-taglib-sharp` corrupts that layout.

Ogg and Opus are written by Mutagen only. `node-taglib-sharp` leaves the page
numbers after the tags as they were when the tags take more or fewer pages, and
omits the end of tags whose length is a multiple of 255. Reading them goes
through `readMediaMetadata`: `music-metadata` stops after twelve pages, within
the cover, unless it has to know the length.

Mediabunny is not a safe tag writer for Discogenius. It is a remuxer when used
for this job, and its MP4 output changed Dolby Atmos container signaling and
did not round-trip the MusicBrainz, ReplayGain, and Discogenius custom atoms.

Tag writing and technical media analysis remain separate responsibilities.
TagLib writes tags; the technical reader/prober remains responsible for codec,
quality, spatial, and video facts. FFmpeg remains for real extraction,
transcoding, downmixing, or remuxing—not routine tag changes.

## Real preservation corpus

The live corpus is local and gitignored under
`downloads/tag-writer-benchmark/`. It was downloaded through Discogenius's
configured provider tooling and is not a generated codec simulation.

| Sample | Provider | Actual media | Size |
| --- | --- | --- | ---: |
| Lossy stereo | TIDAL | AAC-LC, 44.1 kHz, stereo, M4A | 7,735,534 B |
| Lossless stereo | TIDAL | FLAC, 44.1 kHz, stereo | 22,170,938 B |
| Spatial audio | TIDAL | E-AC-3/JOC, 48 kHz, 5.1, M4A | 17,649,141 B |
| 1080p video | TIDAL | H.264 1624×1080 + AAC | 95,459,943 B |
| 4K video | Apple Music | HEVC Main 10 3840×2160 + AAC | 506,953,412 B |

The Atmos source carries compatible brand `dby1`, an `ec-3` sample entry, and a
`dec3` box reporting Dolby Atmos complexity index type 16.

## Writer results

Every candidate wrote title, artist, album artist, album, comment, lyrics,
MusicBrainz Recording ID, ReplayGain, a Discogenius custom field, and a
replacement cover.

| Writer | FLAC | AAC M4A | Atmos M4A | 1080p MP4 | 4K MP4 | Result |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| node-taglib-sharp | 53.67 ms | 56.21 ms | 61.87 ms | 120.87 ms | 69.28 ms | Passed provider corpus |
| Mutagen | 343.29 ms | 210.37 ms | 312.30 ms | 53.47 ms | 73.28 ms | Passed provider corpus |
| Mediabunny | 148.63 ms | 117.84 ms | 123.10 ms | 330.79 ms | 1,276.56 ms | Rejected |

These are in-library write plus reread times. They exclude process startup and
the outer atomic-copy policy.

For both TagLib and Mutagen:

- encoded audio and video packet hashes were unchanged;
- duration, channel count, sample rate, dimensions, and stream count remained
  readable;
- replacement artwork was readable;
- MusicBrainz, ReplayGain, lyrics, and custom fields round-tripped;
- the Atmos `ec-3` and `dec3` boxes were byte-identical;
- the `dby1` brand and Atmos complexity index remained present.

Mediabunny kept the encoded E-AC-3 packets but rebuilt the MP4:

- `dby1` was removed from compatible brands;
- `dec3` changed from 15 bytes to 13 bytes;
- MP4Box no longer reported the Atmos complexity index;
- custom MP4 atoms did not round-trip through Mutagen;
- track order changed on M4A files.

The additional FFmpeg-created `mdta/keys` regression exposed a separate
node-taglib-sharp limitation. TagLib's cover write made that file unreadable;
Mutagen preserved it. Discogenius now detects this layout before mutation and
routes it to Mutagen.

## Production verification policy

A TagLib write now verifies once:

1. FLAC and MP3 reuse padding in place when the new metadata fits the leading
   tag. The audio tail of the probe is compared before the original head is
   patched. A write that does not fit copies the file and replaces it.
2. MP4 and M4A tag-only changes stay in place when `mdat` is before `moov`
   (the usual ffmpeg layout): TagLib saves on the original and the `moov` tail
   is restored if the tag read-back or the layout check fails. When `moov` is
   before `mdat`, the header is rendered on a probe and patched back only when
   a `free` or `skip` atom at or after `stco` can absorb TagLib's growth, and
   chunk offsets are put back so `mdat` does not move. Otherwise the file is
   copied. `mdta`/`keys` files still go to Mutagen and are not patched.
3. The only value check is one TagLib read-back of the requested tags and
   cover. FLAC and MP3 no longer take a second structure parse. MP4 keeps a
   lightweight check: `ftyp` bytes (including an Atmos `dby1` brand), `mdat`
   payload length, and the raw `dec3` / `ec-3` / `dac3` sample-entry atoms.
   An in-place success also requires the `mdat` offset and chunk offsets to
   stay put.

An in-place write is crash-safe. Before the original is patched, the bytes
needed to undo that region are written to a sibling
`.discogenius-tag-undo-<id>.bin`, and the intent is fsynced (file and
directory) as `.discogenius-tag-undo-<id>.json` plus a pointer in
`config/tag-undo/`. The intent is not a `FileMutationJournal` row: inserting
one would take the SQLite write gate while the retag still holds the HDD
permit. `FileMutationJournal.recoverPending()` is still the only startup
entry. It runs before any command touches the folder, under the album-folder
lock and then the HDD permit.

Recovery is deterministic:

- `preparing` (the backup was not durable yet): delete leftovers, do not touch the media file.
- `armed`, and the patched region still matches the pre-write image: delete the backup.
- `armed`, and the region does not match: write the backup back, truncate to the original size, fsync, and delete the backup only after the pre-write image matches. A kill after the patched bytes were fsynced and before verify therefore comes back byte-identical to the original.
- `verified`, and the post-write image matches: delete the backup and keep the new tags.
- `verified`, but the file matches neither image: restore the original, same as `armed`.

OGG, Opus, AAC, and any FLAC, MP3, or MP4 layout that does not fit the in-place rules stay on copy-plus-`rename`. That rename fsyncs the replacement and its directory. A kill leaves either the old file or the new file. Hashing only the patched region (the tag head, or the `moov` tail) keeps a large `mdat` out of the undo hash.

The measurements below are the previous copy-plus-structure path, kept so the
cost of a full rewrite is still visible. A structural reread averaged about
1 ms even for the 507 MB 4K sample. The complete production path for metadata
plus a separate cover update measured:

- Atmos M4A: 207.35 ms;
- 4K MP4: 1,518.64 ms.

The 4K cost is dominated by safe working-file copies, not parsing.

Full packet hashing is intentionally not the default retag behavior. Average
single-pass packet-hash costs on the local SSD were:

| Sample | Header probe | Full packet hash |
| --- | ---: | ---: |
| Lossy M4A | 29.67 ms | 57.58 ms |
| Lossless FLAC | 25.33 ms | 78.57 ms |
| Atmos M4A | 29.07 ms | 76.23 ms |
| 1080p MP4 | 33.41 ms | 289.97 ms |
| 4K MP4 | 26.48 ms | 1,241.19 ms |

A before-and-after hash doubles those I/O costs and will be materially slower
on NAS storage. Packet hashing therefore remains a benchmark, diagnostic, and
future opt-in deep-verification mode. The default path uses atomic mutation,
exact tag/cover rereads, and the inexpensive structural comparison.


## Import and retag verification

Audio imports and retagging use AudioTagService. Ordinary retagging reads the local catalog,
local lyric sidecars and cached covers. Provider lyric discovery requires an
explicit import/repair option. Preview does not rename sidecars.

Lyrics retain line breaks. Verification reads native Vorbis LYRICS, M4A
`©lyr` and ID3 USLT fields because music-metadata's parsed timed-lyric
objects are not the original LRC text. Its common musicbrainz_trackid is a
release-track ID, so it cannot substitute for musicbrainz_recordingid.
MP3 recording IDs use Picard's UFID frame with owner `http://musicbrainz.org`.
Retagging replaces the former custom `MusicBrainz Track Id` text frame.
M4A ISRC writes use the iTunes freeform ISRC field and remove the conflicting
raw isrc atom, including on the Mutagen compatibility path.

The complete canonical recording ISRC list is written, following Picard's
`mbjson.add_isrcs_to_metadata` and format writers: repeated Vorbis ISRC fields,
multiple iTunes freeform ISRC values, and ID3 TSRC text values. ID3v2.3 uses
Picard's slash-separated representation because that version lacks general
multivalue text support. Verification compares normalized sets. A provider ISRC
is a fallback only when the canonical list is empty; provider evidence is not
silently added to MusicBrainz facts. A missing ISRC in MusicBrainz alone does
not establish a bad match, and an edition barcode alone does not establish the
identity of each track.

The canonical tag integration tests write real FLAC, M4A and MP3 files against
the active schema, embed a local sidecar with tag scrubbing enabled, and require
a second retag and preview to report no changes. The M4A ISRC regression begins
with an existing Apple freeform field and checks decoded audio preservation.

## Managed fields and cleanup

Audio and video retagging share the native-field diff. A file whose
`managed_tag_fingerprint` already equals the catalogue projection (policy,
scrub flag, ReplayGain, lyrics and cover flags, album-artist mode, tag
standard `picard-v1`, and the managed tag values) is skipped without opening
it. The stored prefix stays `retag:v1:`. A null fingerprint, or a hash from
before this tag standard, is opened once. Obsolete aliases of managed fields
are removed during that diff. Unrelated custom tags remain unless
`scrub_audio_tags`, exposed as "Remove unmanaged tags", is enabled. Turning
scrub on changes the fingerprint, so each file is opened once and custom tags
are removed in the same write. Cover art follows its separate policy, and
MP4 iTunSMPB playback information is preserved. The TagLib read-back is the
only post-write check; retag does not parse the file again with music-metadata.

Deploying a new tag-standard id does not rewrite the library by itself.
`write_audio_tags_policy = "all_files"` still only writes tags for files an
explicit Retag opens: Retag artist, Retag files, or Regenerate tags. Scan,
catalog refresh, curation, and importing a sibling do not compare
`managed_tag_fingerprint` and do not open existing audio to apply the new
standard. A download import writes tags only on the file ids that import just
inserted. A poisoned import repairs only the file ids it had already placed.
An already queued RetagArtist that resumes after the deploy does rewrite the
files it has not finished, because those stored fingerprints no longer match.
That is the explicit retag continuing, not a scan. Cover sync can still
replace an embedded cover when artwork refresh asks it to; it does not retag
the other fields.

## ReplayGain and the ALAC to FLAC repack

ReplayGain measured from a file lives on `TrackFiles.replaygain_track_gain`,
`_track_peak`, `_album_gain` and `_album_peak`. When the track gain is set,
retag writes those four tags from it and removes any of them that is missing.
Otherwise the provider's track gain is used as before and album gain from other
tools is removed when there is no track gain. An import upsert or a rescan that
sees new bytes at the path (different size, or same path with a new mtime)
clears the four columns.

The daily *Measure ReplayGain* task (`BackfillReplayGain`) picks editions
with a stereo track that has no album gain. It runs `rsgain custom --album
--output` in scan-only mode under `ionice -c3 nice -n 19`, inside the album
folder lock and HDD permit. Values are ReplayGain 2.0: -18 LUFS, sample peak,
album loudness pooled over all blocks of the edition. It stores them and then
calls retag with `onlyTagKeys` limited to the four ReplayGain keys. That write
skips cover and lyrics and keeps the managed-tag stamp, so the tag policy is
not applied to existing files. Stored values are the checkpoint: an album that
was measured is no longer selected.

With `quality.lossless_storage = "flac"` (Settings → Audio quality → Advanced,
default on), stereo 16/24-bit ALAC, WAV, AIFF, WavPack and APE become FLAC.
Download imports convert in the workspace, manual imports right after the
import, and the daily *Store Lossless as FLAC* task (`ConvertLossless`)
converts library files. ffmpeg decodes to raw PCM and stops at the first packet
it cannot read (an ALAC source is then repaired in a copy with `alacfix` and
tried once more), which feeds
`flac -8 --verify`, and Node hashes the same PCM. The file is replaced only
when the FLAC STREAMINFO MD5 equals that hash. The FLAC stays in the same
folder under the same stem. TagLib then copies every tag, the embedded lyrics
and all pictures from the source (music-metadata for WavPack: lyrics and
pictures), and the MD5 is checked again. Retag then writes Discogenius' own
tags on top; lyrics without a sidecar survive because they are already in the
file. ReplayGain from the source tags is stored on the row first. Lossy codecs,
E-AC-3/TrueHD (Atmos), more than two channels, float and 20/32-bit PCM are
left as they are. With `quality.recompress_flac_level8` the same task
trial-encodes each unchecked FLAC and replaces it only when level 8 saves more
than `flac_recompress_min_saving_percent` (0.5) or `flac_recompress_min_saving_kb`
(1024); every checked FLAC gets `flac_level8_checked = 1`.

The library passes (lossless storage, recompress, ReplayGain, compression
report) run up to `quality.file_pass_workers` jobs at once (0 = half the CPU
threads, at most 4 when a library root is rotational). A job
encodes at `nice -n 10` / `ionice -c2 -n7` with no lock held, and replaces the
library file only when that is still the file it read.

A read-back that does not match the requested text is a warning, not a file
error. The original file is kept: in-place undo restores it, and a copy that
fails verification is discarded. That covers `TagLib verification failed`,
multi-value order, artist-id lists, ISRC sets, a removal that did not stick,
and a cover whose stored bytes differ. Those notices do not fail the command.
A command whose only problems are warnings ends `completed`, and its
description includes the warning count and a short sample.

These stay file errors, and the message is the writer’s own cause rather than
a bare “Metadata write failed”: MP4 layout, `ftyp`, `mdat` length, sample
entry, or chunk-offset checks; a strip whose clear verification failed; and
read-only, permission, or lock failures (`EACCES`, `EROFS`, `EPERM`, `EBUSY`).

An album cover is validated once per album before it is embedded. A file ffmpeg
cannot decode, including a `cover.jpg` whose JPEG header parses but whose
scan data is corrupt, is not the canonical cover anymore: it is removed, then
replaced through the normal artwork resolve and materialize path when that
path can produce a readable image. Otherwise the tracks are tagged with no
embedded cover and the album records one warning. One bad cover does not
fail every track.

`album_artist_mode` chooses ALBUMARTIST. `plex_jellyfin` (default) writes one
primary artist in MusicBrainz spelling, or Various Artists when that release
credit is the MusicBrainz Various Artists artist. `picard` writes the full
release credit with MusicBrainz join phrases (`A & B`, `A feat. B`). A saved
`full_album_artist_credit: true` migrates to `picard`. ALBUMARTISTS is the
credited-as list in MusicBrainz order in both modes. ALBUMARTISTSORT and
MUSICBRAINZ_ALBUMARTISTID match the people in ALBUMARTIST. ARTIST is the track
credit with join phrases. ARTISTS is each artist's own MusicBrainz name, so a
player does not split one MBID into two spellings.

Multi-value fields are one Vorbis key per value, null-separated ID3v2.4 text,
and multiple MP4 freeform strings. ID3v2.3 files are not upgraded. New empty
ID3 tags are written as v2.4. Navidrome reads M4A `----:com.apple.iTunes:ALBUMARTISTS`
as repeated `albumartists` after it strips the freeform prefix and lowercases
the name. A single `"; "`-joined string would stay one artist, so the writer
does not join those values.

| Field | Vorbis | ID3 | MP4 | Source |
| --- | --- | --- | --- | --- |
| ALBUMARTIST | ALBUMARTIST | TPE2 | aART | Primary MB name, VA, or full credit |
| ALBUMARTISTS | ALBUMARTISTS | TXXX:ALBUMARTISTS | freeform ALBUMARTISTS | Credited-as names |
| ARTIST | ARTIST | TPE1 | ©ART | Track credit with join phrases |
| ARTISTS | ARTISTS | TXXX:ARTISTS | freeform ARTISTS | Each artist's MB name |
| MUSICBRAINZ_ARTISTID | MUSICBRAINZ_ARTISTID | TXXX:MusicBrainz Artist Id | freeform MusicBrainz Artist Id | Track artist MBIDs |
| MUSICBRAINZ_ALBUMARTISTID | MUSICBRAINZ_ALBUMARTISTID | TXXX:MusicBrainz Album Artist Id | freeform MusicBrainz Album Artist Id | People in ALBUMARTIST |
| LABEL | LABEL | TPUB | freeform LABEL | Release labels |
| CATALOGNUMBER | CATALOGNUMBER | TXXX:CATALOGNUMBER | freeform CATALOGNUMBER | `release_label.catalog_number` |
| ASIN | ASIN | TXXX:ASIN | freeform ASIN | `release_meta.amazon_asin` |
| SCRIPT | SCRIPT | TXXX:SCRIPT | freeform SCRIPT | `script.iso_code` |
| LANGUAGE | LANGUAGE | TLAN | freeform LANGUAGE | Release `language.iso_code_3` |
| DISCSUBTITLE | DISCSUBTITLE | TSST, or TXXX:DISCSUBTITLE on v2.3 | freeform DISCSUBTITLE | Medium name |
| ORIGINALDATE | ORIGINALDATE | TDOR | freeform originaldate | Release-group first release date |
| ORIGINALYEAR | ORIGINALYEAR | TXXX:originalyear | freeform originalyear | Year of that date |
| COMPILATION | COMPILATION=1 | TCMP | cpil | Various Artists release |
| ARTISTSORT | ARTISTSORT | TSOP | soar | Track sort names with join phrases |
| ALBUMARTISTSORT | ALBUMARTISTSORT | TSO2 | soaa | Sort names of the ALBUMARTIST people |
| GENRE | GENRE | TCON | ©gen | Release genres |
| RELEASETYPE | RELEASETYPE | TXXX:MusicBrainz Album Type | freeform MusicBrainz Album Type | Primary and secondary types |
| Track totals | TRACKNUMBER, TRACKTOTAL, DISCNUMBER, DISCTOTAL | TRCK and TPOS as n/m | trkn, disk | Canonical positions |
| COMPOSER | COMPOSER | TCOM | ©wrt | Relationship credits, release then recording then work |
| COMPOSERSORT | COMPOSERSORT | TSOC | soco | Composer sort name, or the credited name when sort is empty |
| LYRICIST | LYRICIST | TEXT | freeform LYRICIST | Lyricist and librettist. Skipped on an instrumental work |
| WRITER | WRITER | TXXX:Writer | freeform writer | Writer |
| ARRANGER | ARRANGER | TIPL pair `arranger` | freeform arranger | Arranger, including instrument, orchestral, and vocal arranger |
| CONDUCTOR | CONDUCTOR | TPE3 | freeform CONDUCTOR | Conductor |
| PRODUCER | PRODUCER | TIPL pair `producer` | freeform PRODUCER | Producer |
| ENGINEER | ENGINEER | TIPL pair `engineer` | freeform ENGINEER | Engineer, audio, and sound. Mastering is stored and not written |
| MIXER | MIXER | TIPL pair `mix` | freeform MIXER | Mix |
| DJMIXER | DJMIXER | TIPL pair `DJ-mix` | freeform DJMIXER | Mix-DJ. A medium attribute keeps it on that medium only |
| PERFORMER | PERFORMER `Name (role)` | TMCL pairs | not written | Instrument and vocal attributes. MP4 has no performer tag |
| WORK | WORK | TXXX:WORK | ©wrk | Work title from a performance relationship |
| MUSICBRAINZ_WORKID | MUSICBRAINZ_WORKID | TXXX:MusicBrainz Work Id | freeform MusicBrainz Work Id | Work MBID |
| MUSICBRAINZ_COMPOSERID | MUSICBRAINZ_COMPOSERID | TXXX:MusicBrainz Composer Id | freeform MusicBrainz Composer Id | Composer MBID |
| DIRECTOR | DIRECTOR | TXXX:DIRECTOR | ©dir | Audio or video director |

A retag removes fields Discogenius used to write and no longer owns:
PROVIDER_URL, TXXX/freeform Track Number, Track Count, Disc Number, Disc Count,
ITUNESADVISORY (the MP4 `rtng` atom stays), DISCOGENIUS_ALBUMARTIST_MBIDS,
RELEASETIME, and ACOUSTID_FINGERPRINT (Vorbis `ACOUSTID_FINGERPRINT`, ID3
`TXXX:Acoustid Fingerprint`, MP4 `----:com.apple.iTunes:Acoustid Fingerprint`).
`ACOUSTID_ID` is written. Provider sort atoms:

- `soal` (MP4 album sort) is stripped. Picard writes it only for an album sort
  name. MusicBrainz releases have no sort-name field here, and Apple's atom
  often appends edition text.
- `sonm` (MP4 title sort) is stripped for the same reason. Recordings have no
  separate sort title in this catalogue.
- `soco` is Picard's composersort (`COMPOSERSORT` / `TSOC` / `soco`). A retag
  writes it from MusicBrainz composer sort names and does not treat it as legacy.
- `©pub` is stripped only when a MusicBrainz label is written. Picard stores
  the label as `LABEL` / `TPUB`, not `©pub`. A file with no label keeps the atom.

The chromaprint stays in `TrackFiles.fingerprint` for matching. Picard leaves
the fingerprint out unless "Save AcoustID fingerprints" is on, and that option
defaults off. A user tag such as DISCOGENIUS_CUSTOM is left in place unless
"Remove unmanaged tags" is on.
Embedded lyrics are plain text (LYRICS, USLT, ©lyr). Synced lyrics stay in the
`.lrc` sidecar.

The audio parity matrix round-trips these fields for FLAC, Ogg Vorbis, Opus,
MP3, M4A AAC, M4A ALAC (`-c:a alac -f mp4`), AAC ADTS, WAV, classic AIFF
(FORM AIFF), and `.aif` (the same ID3 writer as `.aiff`). `.mp4` audio uses
the same atom writer as M4A; the matrix files are `.m4a` because that is the
audio extension. WMA, APE, MP2, a bare `.alac` file, and AIFF-C are left
unchanged: TagLib cannot store this tag set there, and ffmpeg is not used as
a half-tag fallback. The importer also accepts `.mkv`, `.mp4`, `.m4v`,
`.mov`, `.webm`, and `.ts` as video. Those are not audio-matrix rows. Music
video MP4 and MKV have their own writer. `.m4v`, `.mov`, `.webm`, and `.ts`
stay out of the audio writer: TagLib does not open them, and a partial ffmpeg
rewrite would drop Picard's multi-value fields. Catalog number, ASIN, script,
and language are empty until the next MusicBrainz mirror import. A mirror
payload that carries the field overwrites it, including a removal (empty ASIN,
script, language, or catalog-number list). A WS or Servarr payload that omits
the field keeps the stored value. Disc subtitle
and the release-group first release date were already stored. `user_version`
stays 46.

Relationship credits are written only after a mirror refresh has set
`Recordings.relationship_credits_at`. A retag before that leaves composer and
performer tags already in the file alone. An empty mirror result clears those
tags. The WS provider has no relationship graph, so it does not delete stored
credits. A mirror error is logged and skipped. Rows live in
`CatalogRelationshipCredits` and `RecordingWorks` (recording, release, and work).
`artist_mbid` is text. These people are not monitored artists. Replacing the
credits of 500 recordings, two credits each, measured about 10 ms. Work language
is not copied onto LANGUAGE. Credited-as alias sort names are not in the mirror
query; composersort uses the artist sort name.

Music videos use a player map, not Picard. MP4 (the atom writer): ©nam, ©ART,
©day, ©gen, freeform ARTISTS, freeform MusicBrainz Track Id and MusicBrainz
Artist Id, ISRC, `stik=6`, plus the credit atoms above when the recording's
credits are known. Album is written when the recording has a release title.
Genre is the release-group genre list. A retag strips PROVIDER, PROVIDER_URL,
PROVIDER_ID, YOUTUBE_VIDEO_ID, QUALITY, the copyright atom, album artist, and
the release and release-group MusicBrainz ids this writer used to add.

MKV and WebM are accepted by the importer. TagLib cannot open an ffmpeg
Matroska file whose tag target type is outside 0–70, so those containers are
remuxed with ffmpeg (`-map 0 -c copy`) and the same names ffprobe shows
(`title`, `artist`, `ARTISTS`, `date`, `genre`, `MUSICBRAINZ_TRACKID`,
`MUSICBRAINZ_ARTISTID`, `ISRC`, and Vorbis-style credit names). A second retag
skips. ENCODER and DURATION stay. `.ts` is not tagged. No new cover is fetched
on a video retag; an attached picture already in the file is left in place.

Track and edition artist IDs come from their respective canonical credits.
ISRCs and artist IDs retain multiple native values. MP4 uses native integer
advisory/media-kind atoms; music videos have media kind 6. Barcode and original
date fields follow Picard's format mappings. Explicit edition context supplies
album identifiers; ambiguous provider membership does not invent one.

Video imports tag the exact returned TrackFiles rows and fail on tag-write
errors. Artist retagging also includes videos. Video tag writes verify the
result and a second unchanged retag skips the file. The real MP4 integration
test checks that encoded audio and video hashes remain unchanged.
