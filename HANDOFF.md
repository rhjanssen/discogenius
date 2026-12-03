# Session Handoff

- **Branch**: `agent/issue-207`, from `main` (`ea72181a`). Issue #207 (Phase 0 agent workflow).
- **Done**:
  - `timeout-minutes` on every job in `agent-dispatch.yml`: `route` 5, `gemini-agent` 120, `claude-agent` 120.
  - Cursor cloud dispatch removed: `cursor-agent` job, `agent:cursor` / `@cursor` triggers, the `cursor` dispatch input, the auto-route and quota-failover hops to Cursor, and `cursor`/`cursor-cloud` in `dispatch.mjs` / `usage-status.mjs`. When Claude and Gemini are both `quota-exhausted`, the workflow comments and stops.
  - `AGENT_QUOTA_STATUS`: the workflow and `usage-status.mjs` ignore the value when `updatedAt` is older than 5 hours. The workflow no longer reads `claudeCooldownUntil` / `geminiCooldownUntil`, which nothing ever wrote. Fixed `${QUOTA_VAR:-{}}`, which added a stray `}` to every non-empty value.
  - Claude effort fallback in the workflow changed from `xhigh` to `medium` (repo var `CLAUDE_EFFORT` still wins).
- **Half-done**: the `agent-dispatch.yml` changes are not on the branch. The GitHub App token cannot push workflow files, so the patch is in the PR body. Apply it with `git apply` and push it with a token that has workflow scope.
- **Verification**: full `yarn ci` green. actionlint 1.7.7 with shellcheck reports no new findings. The jq freshness check and `freshQuotaVar` were exercised against fresh, stale, empty and malformed values.
- **Live-verified**: no workflow dispatch was run (pushing workflow changes needs the PO's token).
- **Open questions for PO**: the variable can only be written with a token that has Actions-variables write. Run `node scripts/agent-env/usage-status.mjs` on the machine with Claude Desktop to refresh it, or `gh variable delete AGENT_QUOTA_STATUS --repo rhjanssen/discogenius` to drop the stale value. The `CURSOR_API_KEY` secret is now unused and can be deleted.
