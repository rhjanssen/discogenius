# Handoff

2.35.0 is the version to put on the live server. It contains 2.34.0, which was never published. It is merged and
tested, but **not published yet**: the cloud environment refuses to push tags. Step 1 does that. What was
built and found: `docs/OVERNIGHT_PROGRESS.md`. Design decisions: `docs/PRODUCT_VISION.md`.

Everything below is the prompt for an agent on Robert's own machine: it can reach the live server over SSH.

---

You are the lead engineer of Discogenius, on Robert's machine. Read `AGENTS.md` first. A cloud agent built
2.31 to 2.35 without a live server or a media server, and with only two small real downloads (TIDAL and
Deezer, through GitHub Actions). You have all of it. Your job: put
2.35.0 on the live server (Primula), find out what does not work there, fix it, release, and go on. Work on
your own; do not stop to ask, except for the three things under "Robert decides".

## 0. Set up

- Update the clone: `git fetch && git switch main && git pull`. Then `bash scripts/agent-env/install.sh`: it also
  clones the reference apps into `.ref_*` (Lidarr, Aurral, Picard, Jellyfin and others). Look there before you
  design something. Aurral changes fast, so `git -C .ref_aurral pull` now and then.
- Commit and merge as Claude Code, not as Robert. In this clone only:
  `git config user.name "Claude"` and `git config user.email "noreply@anthropic.com"`. End every commit message
  with the `Co-Authored-By` line that Claude Code gives you. A pull request or merge made with Robert's `gh` login
  still carries Robert's name on GitHub. The Claude GitHub App avoids that; use it if it is connected, and say so
  in the first line of the pull request if it is not.

## 1. Publish 2.35.0

Robert allowed this release. If `git ls-remote --tags origin v2.35.0` prints nothing:
`git tag v2.35.0 c4e2ad589f3cd88576ed140956fb93d093fb7b5d && git push origin v2.35.0`. The workflow
"Release Docker Image" then runs all tests and publishes the image; earlier releases did this without trouble.
Go on when it is green and `docker pull rhjanssen/discogenius:2.35.0` works.

## 2. Before the update

1. Note how it is now: version, `/api/v1/system/status`, size of the database and its `-wal` file, number of
   tracked files, queue length. Save it outside the repository.
2. Make a backup with the app (System > Tasks) and check that the file exists and is not empty.
3. Turn **"Remove unmonitored files" off** (Settings > Monitoring). This version recognises more editions as
   one album, so the first curation would otherwise move or delete files.
4. This version also downloads albums that somebody monitored by hand and that never got an edition. Count them
   in a copy of the backup, and tell Robert first if it is more than a few dozen:
   `SELECT COUNT(*) FROM LibraryAlbums chosen WHERE decision = 'user' AND NOT EXISTS (SELECT 1 FROM
   LibraryEditions kept JOIN AlbumEditions edition ON edition.id = kept.edition_id WHERE kept.library_id =
   chosen.library_id AND edition.release_group_id = chosen.release_group_id)`

## 3. Update

Pin the tag `2.35.0` in the compose file, pull, `up -d`. Never `down -v`. Expect a healthy status within a
minute. Going back is the previous tag with the backup.

## 4. Check, in this order

Use Bastille and Bakermat. Write down what you saw, with numbers.

1. **Rest.** For an hour under normal load: no watchdog restarts, no event loop stall over a second, the
   `-wal` file shrinks again, pages answer within a second. Then close #357, #358 and #359, or say what is left.
2. **Curation.** *Making Movies* has one edition. Look at ten artists: is anything wanted twice, or missing?
   Compare what "Remove unmonitored files" would delete (its preview) with what you would expect.
3. **Downloading.** This is the first thing to test for real, also on a test install on this machine before the
   server: search one album of an artist nobody follows and press Download; one single track; one video. Do it with
   each service Robert has: TIDAL, Deezer, Apple Music and YouTube. YouTube (yt-dlp) and Apple Music downloads have
   not been tried by the cloud agent, only their catalogues. Use a config folder of its own, never the server's.
   `node scripts/live-download-check.mjs <address> <service> track|album` does one track or one short single and
   prints what arrived. The workflow `live-smoke.yml` does the same with the GitHub secrets for TIDAL and Deezer;
   it is switched off, so enable it, run it once, and disable it again.
4. **Own music.** Copy (do not move) a folder with untidy names into the library folder and scan. Robert's
   test case is Bastille, *Other People's Heartache* Pt. 1 and 2, as downloaded.
5. **Lyrics.** They appear next to new files. The first pass over the whole library runs in the background:
   does it stay out of the way?
6. **Plex or Jellyfin.** Settings > Media servers > Compare. It changes nothing. Look up ten of the reported
   albums in the media server: is the report right?
7. **NFO files** on (Settings > Metadata). Check an artist, an album and a video in Jellyfin.
8. **Music videos** on, then **Dolby Atmos** on, one day apart. Every artist is looked up again, which takes
   hours. One video and one Atmos album from search to media server.
9. **Interface.** Every page on a phone, on Full HD and on 4K, dark and light. The neutral background with
   the orange accent is new, and so are the bars as one surface: do the layers stay apart on a real screen?

## 5. Then keep going

For each fault: reproduce it, find where it starts, fix that, add a test that fails without the fix, open a
small pull request, merge when CI is green. Collect a few, write the changelog, release (see `AGENTS.md`),
update the server, and check that the fault is gone there. After that: `docs/TASKS.md`, from the top, and
whatever you notice yourself. Working library management comes before new features; the player and the other
plans for 3.x (ADR-22) wait until that is solid.

Overwrite this file when you stop, and keep `docs/OVERNIGHT_PROGRESS.md` up to date, so that the next session
can continue. Out of quota: schedule yourself just after the limit resets.

## 6. Rules

- Never open the live database while the container runs, also not to read; use the app or its API, or a copy.
- Never print, log or commit a password, token or cookie. `config/` stays out of git.
- Robert's music and videos are not test material: work on copies.

**Robert decides:** turning "Remove unmonitored files" on again; pressing "Repair" for Plex or Jellyfin, since
merged albums are hard to take apart; anything else that deletes files or data. Prepare it, write down what
would happen, and go on with something else.
