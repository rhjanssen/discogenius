# Handoff

- **Branch**: `main` holds everything for 2.31.0; version and changelog are set, the tag is not.
- **Done**: #299, #302, #294, #140, the download pipeline and the interface work. List of PRs and
  findings: `docs/OVERNIGHT_PROGRESS.md`.
- **Half-done**: nothing.
- **Live-verified**: nothing; cloud session without LAN access and without provider calls. After
  deploying, check:
  - the writer hold warnings on the NAS for `scheduler:tick`, `credited-release-groups` and
    `import:media-commit`;
  - the time between two download batches;
  - one Deezer album with an unavailable track;
  - Discover, with the lists of ListenBrainz.
- **Open question for the PO**: publish 2.31.0? `git tag v2.31.0 origin/main && git push origin v2.31.0`
  builds and publishes the Docker image.
