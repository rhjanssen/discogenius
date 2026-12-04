# Session Handoff

- **Branch**: `agent/issue-218`, from `main` (`e2568e86`). Issue #218: product vision and target architecture.
- **Done**: `docs/design-review/2026-12-product-vision.md` (docs only). It covers:
  - Garrett's five planes (strategy, scope inventory, structure and flows, ASCII/Mermaid wireframes per page, Fluent v9 + UltraBlur surface).
  - The backend diagnosis of lock-ups, inefficient reads and writes, and missing caching, with `file:line` from our code, `.ref_lidarr` and `.ref_aurral`, and the #217 numbers.
  - The target data-access and job architecture, and a per-module remove / rewrite / keep table.
  - A 30-slice roadmap with acceptance criteria and measurements, and the fit of PRs #211, #212, #213, #217 and #201.
  - It supersedes the synthesis §4 phase list. The decisions file stays binding.
- **Half-done**: none.
- **Verification**:
  - One new measurement: preparing a statement per call (our pattern) against reusing it, through the real `db` proxy on the active schema, 20,000 iterations each. Simple lookup 8.6 µs vs 2.7 µs; 4-table join 32.2 µs vs 3.2 µs. The script was `/tmp/dgbench/prep.ts` and is not committed.
  - `yarn ci`: see the PR body.
- **Live-verified**: not live-verified (cloud runner, no LAN, no provider tokens).
- **Open questions for PO** (doc §12):
  1. Running and queued commands under System → Tasks (Lidarr) instead of Activity?
  2. Route `/lists` instead of `/playlists`?
  3. UltraBlur on heroes and Now Playing only, or also as a shell tint?
  4. Accept the §1.3 success targets?
  5. Writer thread decided only by the measurements (gate G1)?
  - #212 needs its placeholder routes removed (doc §11, open PRs table).
