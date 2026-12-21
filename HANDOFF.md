# Handoff

- **Branch**: `claude/issue-299-providers-playback` (#301); the other open branches are listed in
  `docs/OVERNIGHT_PROGRESS.md`.
- **Done**: #300 (writer mutex holds) is merged. #301 covers the provider and playback half of #299.
- **Half-done**: download pipeline and #294, see the progress log.
- **Live-verified**: nothing; cloud session without LAN access. After deploying, check the writer
  hold warnings on the NAS for `scheduler:tick`, `credited-release-groups` and `import:media-commit`,
  and one Deezer album with an unavailable track.
- **Open questions for the PO**: none.
