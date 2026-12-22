# Handoff

- **Branch**: `main` holds everything for 2.32.0; version and changelog are set, the tag is not.
- **Done**: the #299 follow-ups from the 2.31.0 live check, #321, #294, monitoring one album, the
  recycle bin and interface polish. PRs and findings: `docs/OVERNIGHT_PROGRESS.md`.
- **Half-done**: nothing.
- **Live-verified**: nothing; cloud session without LAN access and without provider calls. After
  deploying, check:
  - the first start: it converts the track index once, so it takes longer than usual;
  - under full queue load: the size of `discogenius.db-wal`, `busy=1` checkpoints, and the longest
    writer hold on Status. A read of more than a few seconds is now logged by name;
  - `yt-dlp -v` for one YouTube download shows `Generating a gvs PO Token`;
  - one album of an artist you do not follow: only that album arrives;
  - a library scan while downloads run: nothing from `.discogenius-staging` under Unmapped files.
- **Open question for the PO**: publish 2.32.0? `git tag v2.32.0 origin/main && git push origin v2.32.0`
  builds and publishes the Docker image. Close #299 after the live check.
