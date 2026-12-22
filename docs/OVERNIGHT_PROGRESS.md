# Overnight progress (toward 2.31.0)

Started 2026-12-21 22:08 UTC. Updated after each finished unit; the newest state wins.

## Pull requests

| Unit | PR | State |
|---|---|---|
| #299 write stalls | #300 | merged |
| #299 playback, yt-dlp, Deezer, fallback wording | #301 | merged |
| Download pipeline: provider slots, import buffer, TIDAL preflight | #303 | merged |
| #294 downloads and transcoding | #304 | merged |
| #294 tags, NFO and paths | #305 | merged |
| #294 artwork proxy and database | #306 | merged |
| #294 matching | #307 | merged |
| #302 same recording, other master | #308 | merged |
| #140 stray files and Atmos placement | #309 | merged |
| Navigation and page structure | #310 | merged |
| One header for artist, album and video | #311 | merged |
| Unused album list copy removed | #312 | open |
| Player bar with a queue | `claude/ux-player` | this PR |
| Missing page | `claude/ux-wanted` | ready, stands on `main` |
| One hook for file actions, one confirm dialog | `claude/ux-file-actions` | ready, stands on `main` |
| Discover page | `claude/ux-discover` | built on the Missing page |
| Files tab on History | `claude/ux-file-history` | built on Discover |

## Findings

- Most long writer-mutex holds share one cause: SQLite's autocheckpoint ran inside the commit of
  whichever writer crossed 400 WAL pages. With fsync delayed to 300 ms, 3000 small commits had a
  worst commit of 602 ms with autocheckpoint on and 1 ms with it off. Not measured on the live server.
- API tests that do not set `DB_PATH` share the default config database. Run in parallel they can
  report "database is locked"; rerun such a file alone before treating it as a regression.
- Deezer albums were killed 300 seconds after they started, also while they were downloading.
- CI runs only two Playwright specs. Seven others failed on `main` against old text or routes; they
  are repaired with the navigation PR. Run the whole suite before a release.
- On a wide screen the artist and album pages never showed "More", so "Strip tags" and "Delete
  files" could not be reached there.

- The artwork background stayed away when the cover loaded during the 450 ms fade to neutral: the
  cleanup of the fade also removed the new layer. Fixed in #311.
- The CI machine had no `flac`, so every FLAC encoder test was skipped there. #304 installs it.

## Next steps

1. Merge the open PRs in the order of the table.
2. Full Playwright run on `main`, then the 2.31.0 release.
3. Check Discover against the real ListenBrainz: the cloud environment cannot reach it.
