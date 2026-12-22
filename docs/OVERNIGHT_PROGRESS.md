# Overnight progress (toward 2.33.0)

Work after the 2.32.0 live check on 22 December 2026. The list for 2.32.0 is in the git history of
this file.

| Unit | PR |
|---|---|
| #299 start: heavy upkeep after the server answers, backfills once | #335 |
| #299 slow screens: named read workers, index-bound queries, wrong indexes removed | #336 |
| #299 lookups by key: no casts around ids, fixed planner statistics | #337 |
| #299 write lock: compare first, write only what changed | #338 |
| #299 waiting imports: the reason in health, retried every minute | #339 |
| Tests no longer write to the checkout's own database | #340 |
| "Back to automatic" decided in a worker; keeps the choice when nobody follows the artist | #341 |
| Artist page mounts only the cards in view (1.6 s freeze to 0.14 s at 3,000 albums) | #342 |
| Database size: housekeeping keeps up, Compact database removes the unused catalog | #346 |
| Tasks say why they wait and how far they are | #343 |
| Player: lyrics and what plays next | #344 |
| Settings for Plex and Jellyfin, with a check of the folders | #345 |
| Missing leaves out albums that are not out yet | #347 |
| Backups page, and restoring a backup | #348 |
| Chosen albums by "Various Artists" are fetched | #349 |

## Findings

Measured on a generated 10 GB database with 150 reads per second (cgroup limit), the file cache
empty. Not proven on the live server.

- The live database has no planner statistics. SQLite then prefers an index on an equality, also when
  that column has three values: counting lyrics read all of `TrackFiles` through `file_type`. Those
  indexes are gone. That made most slow worker reads short, and long reads are what kept the WAL
  checkpoint at `busy=1`.
- `SelectedAcquisitionPlans` on the right of a LEFT JOIN is built in full for every query. Use
  `leftJoinSelectedPlanSql`.
- A partial index only matches when the query repeats its WHERE clause word for word, list order
  included. The download history index existed and was never used.
- Housekeeping deletes 50 albums per write. On the slow disk one such write took 67 to 125 s.
- About 100 lookups compared ids as `CAST(provider_id AS TEXT)`. A cast hides the column from its index, so every imported track read all items of its provider. A lint rule now refuses it.
- SQLite took `library_id = ?` for a narrow filter and read every monitored edition to find those of one album: 92 s on a cold disk, per artist. `ensurePlannerStatistics` writes five fixed statistics rows at the start. Collected statistics (ANALYZE) took six minutes and turned several searches into full scans, so `CompactDatabase` no longer runs it.

- **Why 12 GB.** On a test database shaped like the live one (667k albums, 8 million tracks) 96% of the
  albums belong to artists nobody follows. They arrive with compilations and credits. `Tracks` is
  2.2 GB with 3.7 GB of indexes, `Recordings` 1.1 GB with 1 GB of indexes, everything else 1 GB.
  There were no free pages, so VACUUM alone would win nothing.
- Housekeeping did remove such albums, 50 at a time, but could not keep up: each track deleted looks
  up about ten indexes at a random place. It now handles up to 5,000 rows of a kind and otherwise
  reports a backlog. Compact database writes a new file without those rows, like VACUUM does.
  Measured: 10.0 GB to 1.1 GB, 638,542 albums removed, in 39 minutes on the slow test disk. Screens
  keep working during it; changes wait. It needs about 2.2 GB of free space.
- A few indexes on `Tracks` add nothing (`idx_tracks_album_release_mbid`, 434 MB). They shrink with the
  table to about 3%, and dropping one reads all of it at the start, so they stay.
- Completed downloads waited for hours behind a database backup, because the backup counted as disk work that nothing may run beside. It only reads the database.

## Next steps

1. Release PR for 2.33.0.
2. After it is live: run Compact Database once at a quiet moment, then check the timings of #299.
3. The rest of `docs/TASKS.md`; from `docs/PRODUCT_VISION.md` V3, V4, V8, V12 and V13 are open.
