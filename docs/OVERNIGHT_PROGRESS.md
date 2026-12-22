# Overnight progress (toward 2.31.0)

Started 2026-12-21 22:08 UTC. Everything below is merged to `main`.

| Unit | PR |
|---|---|
| #299 write stalls | #300 |
| #299 playback, yt-dlp, Deezer, fallback wording | #301 |
| Download pipeline: provider slots, import buffer, TIDAL preflight | #303 |
| #294 downloads and transcoding | #304 |
| #294 tags, NFO and paths | #305 |
| #294 artwork proxy and database | #306 |
| #294 matching | #307 |
| #302 same recording, other master | #308 |
| #140 stray files and Atmos placement | #309 |
| Navigation and page structure | #310 |
| One header for artist, album and video | #311 |
| Unused album list copy removed | #312 |
| Player bar with a queue | #313 |
| Missing page | #314 |
| One hook for file actions, one confirm dialog | #315 |
| Discover page | #316 |
| Files tab on History | #317 |
| One filter menu | #318 |

## Findings

- Most long writer-mutex holds share one cause: SQLite's autocheckpoint ran inside the commit of
  whichever writer crossed 400 WAL pages. With fsync delayed to 300 ms, 3000 small commits had a
  worst commit of 602 ms with autocheckpoint on and 1 ms with it off. Not measured on the live server.
- API tests that do not set `DB_PATH` share the default config database. Run in parallel they can
  report "database is locked"; rerun such a file alone before treating it as a regression.
- Deezer albums were killed 300 seconds after they started, also while they were downloading.
- CI runs only two Playwright specs. Run the whole suite before a release.
- A database of 2.30.8 opens in this version without migration, with the same row count in every
  library table. Going back works too; 2.30.8 then gives one warning about statistics.

## Next steps

1. Tag `v2.31.0` on `main`. That publishes the Docker image.
2. After deploying: the checks in `HANDOFF.md`, then close #299 and #294.
3. Check Discover against the real ListenBrainz: the cloud environment cannot reach it.
4. Monitoring one album of an artist you do not follow, see the first item of `docs/TASKS.md`.
