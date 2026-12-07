# Handover for the 3.0 team

Written in December 2026 against `main` at `release: 2.30.3` (735a9d9d), for human
developers starting on 3.0. The code is the truth. Where an older doc disagrees with the
code, the disagreement is listed in [known-issues-and-3.0.md §4](known-issues-and-3.0.md#4-docs-that-contradict-the-code).

## Read in this order

| # | Doc | What you get |
|---|---|---|
| 1 | [`/AGENTS.md`](../../AGENTS.md) | The binding rules: catalogue model, four authorities, lock order, testing gate. Short, and every line is there because something broke. |
| 2 | [architecture.md](architecture.md) | How the running system is put together: processes and threads, command queue, writer mutex and disk admission, providers, curation, import, schema. With file and function references. |
| 3 | [known-issues-and-3.0.md](known-issues-and-3.0.md) | What works well, measured production hot spots, tech debt, stale docs, and what 3.0 should rewrite and why. |
| 4 | [ui-redesign-fluent.md](ui-redesign-fluent.md) | The 3.0 UI plan: native Fluent 2 / WinUI 3 first, across the five planes, with UltraBlur in place of Mica/Acrylic. Then specific patterns borrowed from Lidarr, Aurral, Jellyfin and Plexamp. |
| 5 | Product vision, `docs/design-review/2026-12-product-vision.md` ([PR #219](https://github.com/rhjanssen/discogenius/pull/219), open at time of writing) | The umbrella design: user needs, IA, page wireframes, backend diagnosis, 30-slice roadmap. These handover docs map the code. They do not repeat the vision. |
| 6 | [`docs/design-review/2026-12-decisions.md`](../design-review/2026-12-decisions.md) | Product-owner decisions. **Binding** where anything else conflicts. |

Companion: `docs/handover/deduplication-review.md` (issue #235 PR 4, separate PR) covers how
discography deduplication works and why Japanese editions survive next to the regular album.

## Topic docs that are still accurate enough to use

- Curation rules: [CURATION_DEDUPLICATION.md](../CURATION_DEDUPLICATION.md)
- Download and import liveness, disk admission, restart resume: [DOWNLOAD_IMPORT_LIVENESS.md](../DOWNLOAD_IMPORT_LIVENESS.md)
- Four authorities and the schema-41 cutover: [SCHEMA_41_AUTHORITY_CUTOVER.md](../SCHEMA_41_AUTHORITY_CUTOVER.md), [DATA_MODEL_TARGET.md](../DATA_MODEL_TARGET.md)
- Provider adapter contract: [STREAMING_PROVIDER_PLUGIN_CONTRACT.md](../STREAMING_PROVIDER_PLUGIN_CONTRACT.md) (provider table is incomplete, see known-issues §4)
- `/ping` vs `/health` vs `CheckHealth`: [HEALTH_DIAGNOSTICS.md](../HEALTH_DIAGNOSTICS.md)
- UltraBlur: [ULTRABLUR_DOCUMENTATION.md](../ULTRABLUR_DOCUMENTATION.md) (minor drift, see ui-redesign §0)

## Getting a dev environment up

- `bash scripts/agent-env/install.sh` (checks `ffmpeg`/`fpcalc`, `yarn install`, reference clones; `SKIP_REFS=1` skips the clones).
- `bash scripts/agent-env/start.sh` starts the API on `127.0.0.1:3737` and Vite on `127.0.0.1:8080`, with repo-local `library/` and `downloads/`.
- Gate before any PR: `yarn ci` (= `yarn lint && yarn typecheck && yarn test:api && yarn build`). `vite build` tolerates type errors, so only `yarn ci` is a real check.
- Judge a change by failing test **names**, not counts (AGENTS.md, Validation checklist).
- Live testing uses the artists Bastille and Bakermat against a real provider token in `config/`.
