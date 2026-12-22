# Overnight progress (toward 2.33.0)

Work after the 2.32.0 live check on 22 December 2026. The list for 2.32.0 is in the git history of
this file.

| Unit | PR |
|---|---|
| #299 start: heavy upkeep after the server answers, backfills once | #335 |
| #299 slow screens: named read workers, index-bound queries, wrong indexes removed | this PR |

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

## Next steps

1. Write lock: credited albums, relationship credits, curation (branch `claude/write-gate`).
2. Why an import waits, in health; ListenBrainz answers that are not JSON.
3. Database size: housekeeping never catches up, duplicate indexes.
4. "Various Artists" albums, then the rest of `docs/TASKS.md`.
