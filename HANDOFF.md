# Session Handoff

- **Branch**: `agent/issue-223`, from `main` (`ac364e95`, release 2.28.4). Issue #223.
- **Done**:
  - Setting `quality.convert_alac_to_flac` (default on), a Fluent `Switch` under Settings → Audio quality. It needs a tag policy other than `no`, because the FLAC is written without tags and Discogenius then tags it.
  - Import: stereo 16/24-bit ALAC in the download workspace is repacked as `<stem>.flac`. ffmpeg decodes to raw PCM, which feeds `flac -5 --verify`, and Node hashes the same PCM. The STREAMINFO MD5 must equal that hash before the ALAC is deleted. ReplayGain from the MP4 freeform atoms is stored on the TrackFiles row, then the normal import retag writes all tags.
  - Library: scheduled task *Convert ALAC to FLAC* (`ConvertAlacToFlac`) runs daily and when the setting is switched on, and can be run from System tasks. Same folder and stem. The row is updated (path, extension, codec, size, expected path). Then the ALAC is deleted, the file is retagged, and Plex/Jellyfin get a folder scan. An earlier FLAC with identical decoded audio is adopted after a crash; a different file is never overwritten.
  - ReplayGain: four new `TrackFiles.replaygain_*` columns (additive migration `track-file-replaygain.ts` plus a partial index). Retag prefers them over provider gain and writes album gain too. Import upserts and rescans clear them when the bytes change. Daily *Measure ReplayGain* task (`BackfillReplayGain`, priority -10) runs `rsgain custom --album --output` scan-only under `ionice -c3 nice -n 19`, one edition at a time, inside the folder lock and HDD permit, with a 2 s pause between albums. It writes only the four ReplayGain tags (`AudioTagService.apply({ onlyTagKeys })`), so the tag policy is not applied to existing files.
  - *Check FLAC Compression* (`CheckFlacCompression`, manual): reads STREAMINFO and the vendor string of up to 500 library FLACs, metadata only. It recommends re-encoding only when 50% or more of the sample is light (block size ≤1152 or libFLAC <1.2).
  - Dockerfile and `install.sh` now install `flac` and `rsgain` (in Debian trixie: flac 1.5.0, rsgain 3.6; checked in `python:3.13-slim-trixie`).
- **Half-done**: none.
- **Verification**: `alac-flac-replaygain.test.ts`, 9 tests with real ffmpeg, flac and rsgain on the active schema. Full `yarn ci`: see the PR.
- **Live-verified**: not live-verified. The cloud runner has no LAN, Plex or library access. Not verified: Plex direct play, no split items after conversion, and the compression report on Robert's library.
- **Open questions for PO**:
  - **CI tool step (needs `workflows` permission, so the bot could not push it):** in `.github/workflows/pull-request.yml` and `release-dockerhub.yml`, change `sudo apt-get install -y ffmpeg` to `sudo apt-get install -y ffmpeg flac rsgain`. Until then, the 6 tests in `alac-flac-replaygain.test.ts` that need `flac` or `rsgain` skip on CI. They pass locally with both installed.
  - Converting a hardlinked ALAC leaves the other link (for example a seed copy) as ALAC. Only the library path changes.
  - The first *Measure ReplayGain* run reads every stereo album once and rewrites the ReplayGain tags (a full file rewrite per track). It is throttled, but on the HDD pool it will run for days. Disable the scheduled task if that is unwanted.
  - Run *Check FLAC Compression* once after deploy and paste the summary into the issue.
