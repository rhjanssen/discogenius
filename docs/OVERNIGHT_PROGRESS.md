# Overnight progress (toward 2.32.0)

Work after the 2.31.0 live check on 22 December 2026. The list for 2.31.0 is in the git history of
this file. Everything below is merged to `main`.

| Unit | PR |
|---|---|
| #299 database check on the backup, WAL checkpoints that do not wait | #322 |
| #299 track index kept by triggers, lists that do not read the catalogue | #323 |
| #299 imports ignore tag files left by a killed process | #324 |
| #321 PO tokens, cookie copy per yt-dlp run | #325 |
| #299 curation decides before it takes the writer | #326 |
| #299 downloaded filter | #327 |
| Editions on the album page with the video library on | #328 |
| Scans skip downloads in progress | #329 |
| Artwork background | #330 |
| Monitor one album without following its artist | #332 |
| Recycle bin | #331 |
| Placeholders and Status text | #333 |

## Findings

- The causes found for #299 match the live report and reproduce on a generated 3.7 GB database. They
  are not proven on the live server.
- The WAL could not shrink because `quick_check` and `foreign_key_check` ran on the live database: one
  read snapshot of 19 seconds on 3.6 GB in memory, much longer on the NAS.
- The write lock goes to the oldest waiter. When that is the busy main thread, every other writer
  waits for it, so slow reads on the main thread also show up as long lock waits.
- Curating an artist with 3,030 release groups held the write lock for 27 s, now 0.2 s. It can still
  occupy the event loop for up to 1.7 s.
- CI runs only two Playwright specs. Run the whole suite before a release.

## Next steps

1. Tag `v2.32.0` on `main`. That publishes the Docker image.
2. After deploying: the checks in `HANDOFF.md`, then close #299.
3. Matching that starts from the album, for "Various Artists": first item of `docs/TASKS.md`.
4. The heaviest list reads still run on the main thread; a read worker would take them off it.
