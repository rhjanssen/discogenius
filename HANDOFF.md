# Handoff

- **Branch**: `main` holds everything for 2.33.0; version and changelog are set, the tag is not.
- **Done**: the #299 follow-ups from the 2.32.0 live check, the size of the database, albums by
  Various Artists, backups page, lyrics and queue in the player, Plex and Jellyfin settings, push
  messages. PRs and findings: `docs/OVERNIGHT_PROGRESS.md`.
- **Half-done**: nothing.
- **Live-verified**: nothing; cloud session without LAN access and without provider calls. After
  deploying, check:
  - the first start builds indexes (4.5 minutes for 10 GB on a slow test disk); the second start must
    be healthy within seconds, and `apple-music-wrapper` must start by itself;
  - under full queue load: Status, Statistics, Queue and Missing, the size of `discogenius.db-wal`
    and the longest writer hold;
  - Compact Database, once, at a quiet moment with a backup made: 10.0 to 1.1 GB took 39 minutes on
    the test disk. Changes wait, screens keep working. It needs about 2.2 GB free;
  - an import updates Plex or Jellyfin (Settings > Media Servers > Test connection first);
  - a test message from Settings > Notifications.
- **Open question for the PO**: publish 2.33.0? `git tag v2.33.0 origin/main && git push origin v2.33.0`
  builds and publishes the Docker image. Close #299 after the live check.
