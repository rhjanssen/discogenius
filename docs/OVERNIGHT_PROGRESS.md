# Overnight progress (toward 2.31.0)

Started 2026-12-21 22:08 UTC. Updated after each finished unit; the newest state wins.

## Pull requests

| Unit | Branch | State |
|---|---|---|
| #299 write stalls | #300 | merged |
| #299 playback, yt-dlp, Deezer, fallback wording | #301 `claude/issue-299-providers-playback` | open |
| Download pipeline: provider slots, import buffer, TIDAL preflight | `claude/download-pipeline` | verified locally, PR after #301 |
| #294 downloads and transcoding | `claude/294-downloads-transcode` | written, PR after the pipeline |
| #294 tags, NFO and paths | `claude/294-tags-paths` | in progress |

## Findings

- Most long writer-mutex holds share one cause: SQLite's autocheckpoint ran inside the commit of
  whichever writer crossed 400 WAL pages. With fsync delayed to 300 ms, 3000 small commits had a
  worst commit of 602 ms with autocheckpoint on and 1 ms with it off. Not measured on the live server.
- `agent/issue-299` held no work beyond `main`.
- API tests that do not set `DB_PATH` share the default config database. Run in parallel they can
  report "database is locked"; rerun such a file alone before treating it as a regression.

- Deezer albums were killed 300 seconds after they started, also while they were downloading.

## Next steps

1. Merge the branches above in order; each one is based on the previous one.
2. The rest of #294 (artwork proxy, matching, database), then #140.
3. Frontend structure and UX audit, then the 2.31.0 release.
