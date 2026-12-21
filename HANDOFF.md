# Session Handoff

- **Issue**: #288 (P2/P3 batch: #280, #282, #283, #284, #285), branch `agent/issue-288` on `main` (5a348512).
- **Done** (all sub-issues):
  - #280: library paths must be absolute (400 + field message); `GET /config/path` returns `env_overrides` (variable + effective path), and those fields are read-only in Settings with the variable named. Tests: `routes/v1/config-path.test.ts`.
  - #282: one shell `OfflineNotice` (TanStack `onlineManager`); Settings shows offline state, or ErrorState + Retry; History "Activity unavailable" has Retry. `e2e/tests/offline.spec.ts`.
  - #283: Tracks list (`DataGrid virtualized`) and Videos grid are windowed (`useWindowListVirtualizer`, `@tanstack/react-virtual`); Tracks pages are faster at deep offsets. Tests: `routes/library-list-scale.test.ts` (< 50 ms at offset 120k on the 168k fixture), `e2e/tests/library-virtualization.spec.ts` (DOM ≤ 2× first page after 40 pages; fails on `main`).
  - #284: named ProgressBar/Spinner, focus returns to openers (`useRestoreFocusTarget`), combobox semantics + Arrow/Escape navigation in search, "N selected" label, focus ring on artist links.
  - #285: Google Fonts removed; Pause disabled with a reason when downloads are disabled (API 409); search rows use Avatar fallback; Activity/History/Unmapped Files naming matches nav, tabs are routes; monitor icon shows state everywhere; Menu props moved off MenuList; removing a downloading item asks for confirmation.
- **Verified**: `yarn ci` green. 12 e2e tests in `queue-dialog.spec.ts`/`resilience.spec.ts` fail identically on `main` (same names). These failures existed before this branch.
- **Not verified**: not live-verified (cloud runner). p95 frame time on the 168k fixture was not measured. Only DOM size and server time were.
- **Open questions for PO**: queue removal confirms only for in-progress items (no undo toast). Is that the product choice you want?
