# Overnight progress (toward 2.31.0)

Started 2026-12-21 22:08 UTC. Updated after each finished unit; the newest state wins.

## Pull requests

| Unit | Branch | State |
|---|---|---|
| #299 write stalls | `claude/issue-299-write-stalls` | open |
| #299 playback, yt-dlp, Deezer, fallback wording | `claude/issue-299-providers-playback` | in progress |

## Findings

- Most long writer-mutex holds share one cause: SQLite's autocheckpoint ran inside the commit of
  whichever writer crossed 400 WAL pages. With fsync delayed to 300 ms, 3000 small commits had a
  worst commit of 602 ms with autocheckpoint on and 1 ms with it off. Not measured on the live server.
- `agent/issue-299` held no work beyond `main`.
- API tests that do not set `DB_PATH` share the default config database. Run in parallel they can
  report "database is locked"; rerun such a file alone before treating it as a regression.

## Next steps

1. #299 part 2 (providers and playback).
2. Download pipeline: provider slots, import buffer and priority, TIDAL preflight.
3. #294 in batches, then #140.
4. Frontend structure and UX audit, then the 2.31.0 release.
