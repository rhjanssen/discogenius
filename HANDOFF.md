# Session Handoff

- **Issue**: #287 (P1 batch: #278, #279, #281 + CI hold-budget flake), branch `agent/issue-287`, rebased on `main` (4b43ce6a). PR #291.
- **Done**:
  - Hold-budget flake: `createBaselineSchemaV41` runs under one write-mutex grant labelled `database:create-baseline-schema-v41` with a stated 5 s budget; every other `sql:CREATE TABLE` keeps the 250 ms default (`database-versioning.test.ts`).
  - #278: disabled libraries count nowhere. Album `wanted`/`monitored_lock`, `albumDecisionView`, and track/video "downloaded" now read enabled libraries only (inline `Libraries.enabled = 1`, the rule the other ~140 readers already use). Route test `routes/v1/album-disabled-library.test.ts`; video test in `video-query-service.test.ts`.
  - #279: validator rejects unmatched `{`/`}`; artist folder rejects `/` and `\` (one folder name). Save already 400s on invalid. Naming saves are immediate (no cancellable debounce, dead `flushNamingSettings` removed); a blur no longer waits for the preview, and dirty fields are sent on unmount. Tests: `naming.test.ts`, `routes/v1/config-naming.test.ts`, `NamingSettingsSection.test.tsx`.
  - #281: local search leg never calls the catalog (one catalog call per query); catalog failure is 503 on the remote leg only; `remoteCatalogAvailable` removed from the search response. Search panel shows per-leg failure (ErrorState / MessageBar + Retry); Unmapped shows ErrorState + Retry. Tests: `search.test.ts`, `e2e/tests/false-empty-states.spec.ts`.
- **Live-verified**: not live-verified (cloud runner, no LAN, no provider tokens). UI checked with Playwright route stubs only.
- **Open questions for PO**:
  - Rejecting `/` in the artist-folder template is a product rule; an existing config with a nested artist folder now fails validation on the next save.
