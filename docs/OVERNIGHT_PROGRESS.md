# Overnight progress (toward 2.33.0)

Work after the 2.32.0 live check on 22 December 2026. The list for 2.32.0 is in the git history of
this file.

| Unit | PR |
|---|---|
| #299 start: heavy upkeep after the server answers, backfills once | #335 |
| #299 slow screens: named read workers, index-bound queries, wrong indexes removed | #336 |
| #299 lookups by key: no casts around ids, fixed planner statistics | #337 |
| #299 write lock: compare first, write only what changed | #338 |
| #299 waiting imports: the reason in health, retried every minute | this PR |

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

- Completed downloads waited for hours behind a database backup, because the backup counted as disk work that nothing may run beside. It only reads the database.

## Next steps

1. Database size: housekeeping never catches up, duplicate indexes.
2. "Various Artists" albums, then the rest of `docs/TASKS.md`.
