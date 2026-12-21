# Handoff

- **Branch**: `claude/issue-299-write-stalls`
- **Done**: SQLite checkpoints run only in the WAL maintenance worker; scheduler, top-track and
  release-group-credit writes hold the writer gate for short chunks only.
- **Half-done**: the provider and playback parts of #299 are on `claude/issue-299-providers-playback`.
- **Live-verified**: nothing; cloud session without LAN access. After deploying, check the writer
  hold warnings on the NAS for `scheduler:tick`, `credited-release-groups` and `import:media-commit`.
- **Open questions for the PO**: none.
- Running log: `docs/OVERNIGHT_PROGRESS.md`.
