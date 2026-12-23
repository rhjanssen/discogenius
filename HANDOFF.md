# Handoff

- **Branch**: `main` holds everything for 2.34.0; version and changelog are set, the tag is not.
- **Done**: #357, #358 and #359, and what testing with the real catalog showed. PRs, findings and next
  steps: `docs/OVERNIGHT_PROGRESS.md`. Design decisions: `docs/PRODUCT_VISION.md`.
- **Half-done**: nothing.
- **Live-verified**: nothing. Tested with real MusicBrainz metadata and artwork, without any streaming
  service, and against a fake Plex and Jellyfin. After deploying, check:
  - "Remove unmonitored files" goes **off before the update**. More editions count as the same album now,
    so with the switch on the first curation deletes or moves files, and the preview only exists in
    2.34.0. Curate, turn the switch on, and look at what it would remove;
  - *Making Movies* has one edition; both are kept only when "Remove duplicates" is off;
  - a library clean-up after a normal scan; when it refuses, the message names the cause;
  - the download worker: no reads of 100 seconds and no watchdog restarts;
  - Settings > Media servers: a folder for stereo, Atmos and videos, then an import, a rename and a
    delete show up in Plex or Jellyfin;
  - Settings > Filters > Albums with other artists: the choice is unchanged ("also albums by others they
    appear on"). Choosing less is what shrinks the 1,469 folders of artists nobody follows.
- **Open question for the PO**: publish 2.34.0? `git tag v2.34.0 origin/main && git push origin v2.34.0`
  builds and publishes the Docker image. Close #357, #358 and #359 after the live check.
