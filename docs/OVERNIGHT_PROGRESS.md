# Overnight progress (toward 2.31.0)

Started 2026-12-21 22:08 UTC. Updated after each finished unit; the newest state wins.

## Pull requests

| Unit | Branch | State |
|---|---|---|
| #299 write stalls | #300 | merged |
| #299 playback, yt-dlp, Deezer, fallback wording | #301 | merged |
| Download pipeline: provider slots, import buffer, TIDAL preflight | `claude/download-pipeline` | open |
| #294 downloads and transcoding | `claude/294-downloads-transcode` | open |
| #294 tags, NFO and paths | `claude/294-tags-paths` | open |
| #294 database writes and artwork | `claude/294-db-artwork` | open |
| #294 matching | `claude/294-matching` | open |
| #302 same audio monitored twice | `claude/issue-302-same-audio` | open |
| #140 stray and missing files | `claude/140-stray-files` | written, PR after #294 |
| Navigation and page structure | `claude/ux-navigation` | in progress |

## Findings

- Most long writer-mutex holds share one cause: SQLite's autocheckpoint ran inside the commit of
  whichever writer crossed 400 WAL pages. With fsync delayed to 300 ms, 3000 small commits had a
  worst commit of 602 ms with autocheckpoint on and 1 ms with it off. Not measured on the live server.
- `agent/issue-299` held no work beyond `main`.
- API tests that do not set `DB_PATH` share the default config database. Run in parallel they can
  report "database is locked"; rerun such a file alone before treating it as a regression.
- Deezer albums were killed 300 seconds after they started, also while they were downloading.

## Next steps

1. Merge the open branches; they are independent of each other. Then rebase #140 and open it.
2. Frontend: navigation and page structure, artist and album header, player, Wanted, Discover.
3. The 2.31.0 release.
