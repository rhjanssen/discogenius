# Overnight progress (toward 2.35.0)

Work of 23 December 2026 after 2.34.0. Earlier lists are in the git history of this file.

| Unit | PR |
|---|---|
| MP3s that carry an ID3v2.3 tag can be tagged | #381 |
| A cancelled cover download no longer kills the worker | #382 |
| Music you add yourself is recognised, filed and tagged by one scan | #383 |
| Lyrics from LRCLIB when the streaming service has none | #384 |
| Pages use the whole window; the round portrait is back | #385 |
| One calm theme colour, and a choice of five | #386 |
| A shorter single version is no reason to keep the single | #387 |
| NFO files name every artist and album by MusicBrainz ID | #388 |
| One track without following its artist | #389 |
| Compare with Plex and Jellyfin, and repair by release ID | #390 |
| Turning on videos or Dolby Atmos looks them up at once | #391 |
| Music videos: search them first, NFO from the catalogue | #392 |
| Covers no longer hold up refreshing artists | #393 |
| One slow album no longer fails the refresh of an artist | #394 |
| Neutral background, orange accent, colours from the artwork; the bars are one surface | #395 |
| No fallback to a service that is not signed in | #396 |
| A single track goes to the album it was asked for | #397 |
| All videos of the artist's YouTube channel; the Videos page loads with year-only dates | #398 |
| Artist name instead of an ID in the tags of artists outside the library | #399 |
| A real download check through GitHub Actions | #400 |
| Search finds albums, and one click downloads one, also when curation had left it out | #401 |
| A music video is listed once when MusicBrainz and YouTube time it differently | #403 |

## Findings

- **Real files show what tests do not.** Two real mixtapes (18 MP3s with untidy names) went in through a scan.
  Four faults came out that no test had: a worker that crashed on every blocked cover, tags that could not be
  written, a correct match refused because MusicBrainz was busy, and a whole second discovery pipeline that
  scanned but never imported. That pipeline is gone (900 lines).
- **Running a fix on real data showed that the fix did not work.** Turning on videos queued a refresh, and the
  refresh skipped every artist as recently checked. The same run showed that the covers of one artist with
  4,265 wanted albums held every other artist for more than ten minutes.
- **When is a song its own version?** MusicBrainz gives every pressing its own recording. Same title, version
  and artist, and a length within the allowance, is one song. "Skateaway" of 6:40 and 6:19 is one; the 4:50
  single version is one too, if you turn that option on. See `CURATION_DEDUPLICATION.md`.
- The repair for Plex sent the ID of the release group, where Plex wants the release, and merged a standard and
  a deluxe edition into one album. It was reachable by API only; nobody seems to have used it.
- **Two real downloads found what a whole simulated library did not:** a track filed in the wrong edition, and an
  ID as the artist name. After that, using the app as a new user (search one album, press Download) found that
  the button never worked for an album the library did not know, and that choosing an album of a followed artist
  could do nothing at all.
- MusicBrainz often answers 503. Nothing may take that for "no".

## Not tested

Really done, with Robert's permission and through GitHub Actions: looking up in TIDAL, Deezer, Apple Music and
YouTube Music, and downloading one track and one short single from TIDAL and from Deezer, up to tags, lyrics,
cover and NFO. The public catalogues of Deezer and YouTube Music were used for a whole library.

Not done: downloading from YouTube or Apple Music, music video or Dolby Atmos files, sign-in, and a real Plex,
Jellyfin or Kodi.

## Next steps

1. The live server: `HANDOFF.md` is the prompt for the agent on Robert's machine.
2. `docs/TASKS.md`.
3. 3.x (player, one file per recording, apps): ADR-22 in `PRODUCT_VISION.md`. After 2.x is solid.
