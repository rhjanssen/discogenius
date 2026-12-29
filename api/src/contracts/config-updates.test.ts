import assert from "node:assert/strict";
import test from "node:test";

import {
  parseBackupConfigUpdate,
  parseFilteringConfigUpdate,
  parseMetadataConfigUpdate,
  parseMonitoringConfigUpdate,
  parsePublicAppConfigUpdate,
  parseQualityConfigUpdate,
} from "./config-updates.js";
import { RequestValidationError } from "../utils/request-validation.js";

test("config update parsers return only validated partial updates", () => {
  const qualityUpdate = parseQualityConfigUpdate({
    audio_quality: "max",
    upgrade_existing_files: false,
  }, {
    audio_quality: "normal",
    video_quality: "fhd",
    video_codec: "h264",
    embed_cover: true,
    embed_lyrics: true,
    upgrade_existing_files: true,
    convert_video_mp4: true,
    extract_flac: true,
  });
  assert.deepEqual(qualityUpdate, {
    audio_quality: "max",
    upgrade_existing_files: false,
  });

  const monitoringUpdate = parseMonitoringConfigUpdate({
    enabled: false,
    monitorNewArtists: false,
  }, {
    enabled: true,
    monitorNewArtists: true,
    removeUnmonitoredFiles: true,
    recycleBinDays: 0,
    removeStrayFiles: false,
  });
  assert.deepEqual(monitoringUpdate, {
    enabled: false,
    monitorNewArtists: false,
  });

  const appUpdate = parsePublicAppConfigUpdate({
    acoustid_api_key: "  ",
  }, {
    acoustid_api_key: "abc123",
  });
  assert.deepEqual(appUpdate, {
    acoustid_api_key: undefined,
  });

  const filteringUpdate = parseFilteringConfigUpdate({
    include_videos: true,
    include_spatial: false,
    include_video_lyric: false,
  }, {
    include_album: true,
    include_single: true,
    include_ep: true,
    include_broadcast: false,
    include_other: false,
    include_compilation: true,
    include_soundtrack: true,
    include_live: true,
    include_remix: true,
    include_dj_mix: false,
    include_mixtape_street: false,
    include_demo: false,
    include_spokenword: false,
    include_interview: false,
    include_audiobook: false,
    include_audio_drama: false,
    include_field_recording: false,
    include_status_official: true,
    include_status_promotion: false,
    include_status_bootleg: false,
    include_status_pseudo_release: false,
    include_status_withdrawn: false,
    include_status_cancelled: false,
    include_status_expunged: false,
    include_spatial: true,
    include_videos: false,
    include_video_official: true,
    include_video_lyric: true,
    include_video_live: true,
    include_video_visualizer: true,
    include_video_official_audio: true,
    prefer_explicit: true,
    skip_single_versions: false,
    enable_redundancy_filter: true,
    compilation_policy: "original_discography",
    credited_scope: "release_and_track_credit",
    require_provider_availability: true,
  });
  assert.deepEqual(filteringUpdate, {
    include_videos: true,
    include_spatial: false,
    include_video_lyric: false,
  });

  const metadataUpdate = parseMetadataConfigUpdate({
    artwork_preference: "provider",
    write_audio_tags_policy: "new_files",
    enable_fingerprinting: false,
    scrub_audio_tags: true,
  }, {
    artwork_preference: "canonical",
    save_album_cover: true,
    album_cover_name: "cover.jpg",
    album_cover_resolution: "origin",
    save_artist_picture: true,
    artist_picture_name: "folder.jpg",
    artist_picture_resolution: "origin",
    save_video_thumbnail: true,
    embed_video_thumbnail: true,
    video_thumbnail_resolution: "1080x720",
    save_lyrics: true,
    save_nfo: true,
    embed_album_review: true,
    enable_fingerprinting: true,
    enable_discovery: true,
    write_tidal_url: false,
    write_audio_tags_policy: "all_files",
    embed_replaygain: true,
  });
  assert.deepEqual(metadataUpdate, {
    artwork_preference: "provider",
    write_audio_tags_policy: "new_files",
    enable_fingerprinting: false,
    scrub_audio_tags: true,
  });
});

test("config update parsers reject unsupported keys and invalid values", () => {
  assert.throws(() => {
    parseQualityConfigUpdate({
      audio_quality: "ultra",
    }, {
      audio_quality: "normal",
      video_quality: "fhd",
      video_codec: "h264",
      embed_cover: true,
      embed_lyrics: true,
      upgrade_existing_files: true,
      convert_video_mp4: true,
      extract_flac: true,
    });
  }, RequestValidationError);

  assert.throws(() => {
    parseQualityConfigUpdate({
      embed_synced_lyrics: false,
    }, {
      audio_quality: "normal",
      video_quality: "fhd",
      video_codec: "h264",
      embed_cover: true,
      embed_lyrics: true,
      upgrade_existing_files: true,
      convert_video_mp4: true,
      extract_flac: true,
    });
  }, RequestValidationError);

  assert.throws(() => {
    parseMonitoringConfigUpdate({
      enabled: true,
      scanIntervalHours: 24,
    }, {
      enabled: true,
      monitorNewArtists: true,
      removeUnmonitoredFiles: true,
      recycleBinDays: 0,
      removeStrayFiles: false,
    });
  }, RequestValidationError);

  for (const recycleBinDays of [-1, 1.5, 366, "7"]) {
    assert.throws(() => parseMonitoringConfigUpdate({ recycleBinDays }, {
      enabled: true,
      monitorNewArtists: true,
      removeUnmonitoredFiles: true,
      recycleBinDays: 0,
      removeStrayFiles: false,
    }), RequestValidationError);
  }

  const baseMonitoring = {
    enabled: true,
    monitorNewArtists: true,
    removeUnmonitoredFiles: true,
    recycleBinDays: 14,
    recycleBinPath: "",
    removeStrayFiles: false,
  };
  assert.deepEqual(parseMonitoringConfigUpdate({ recycleBinPath: "  /trash/discogenius  " }, baseMonitoring), {
    recycleBinPath: "/trash/discogenius",
  });
  assert.deepEqual(parseMonitoringConfigUpdate({ recycleBinPath: "   " }, baseMonitoring), {
    recycleBinPath: "",
  });
  assert.throws(() => parseMonitoringConfigUpdate({ recycleBinPath: "relative/bin" }, baseMonitoring), RequestValidationError);

  const synced = parseMetadataConfigUpdate({
    write_audio_tags_policy: "sync",
  }, {
    artwork_preference: "canonical",
    save_album_cover: true,
    album_cover_name: "cover.jpg",
    album_cover_resolution: "origin",
    save_artist_picture: true,
    artist_picture_name: "folder.jpg",
    artist_picture_resolution: "origin",
    save_video_thumbnail: true,
    embed_video_thumbnail: true,
    video_thumbnail_resolution: "1080x720",
    save_lyrics: true,
    save_nfo: true,
    embed_album_review: true,
    enable_fingerprinting: false,
    enable_discovery: true,
    write_tidal_url: false,
    write_audio_tags_policy: "new_files",
    embed_replaygain: true,
  });
  assert.equal(synced.write_audio_tags_policy, "sync");

  assert.deepEqual(
    parseBackupConfigUpdate({ retention_count: 5 }, { retention_count: 3, retention_days: 30 }),
    { retention_count: 5 },
  );
  assert.deepEqual(
    parseBackupConfigUpdate({ retention_days: 0 }, { retention_count: 3, retention_days: 30 }),
    { retention_days: 0 },
  );
  for (const invalid of [{ retention_count: 0 }, { retention_count: 31 }, { retention_count: 2.5 }, { retention_days: -1 }, { retention_days: 3651 }]) {
    assert.throws(
      () => parseBackupConfigUpdate(invalid, { retention_count: 3, retention_days: 30 }),
      RequestValidationError,
    );
  }
});
