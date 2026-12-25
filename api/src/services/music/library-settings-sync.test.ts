import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  applyLibrarySettingsFromConfig,
  ensureDefaultQualityProfiles,
  stereoQualityProfileName,
} from "./library-settings-sync.js";
import { LibraryCurationRepository } from "./library-curation-repository.js";

/** Minimal tables for bootstrap + settings sync (no full production schema). */
function createMinimalLibraryTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE quality_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      upgrade_allowed BOOLEAN DEFAULT 1,
      cutoff TEXT NOT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      allowed_source_formats TEXT,
      preference_order TEXT,
      continue_upgrades BOOLEAN NOT NULL DEFAULT 0,
      fallback_policy TEXT,
      output_format TEXT,
      transcode_policy TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE MetadataProfiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      release_type_policy TEXT NOT NULL,
      explicit_policy TEXT NOT NULL DEFAULT 'allow',
      require_provider_availability BOOLEAN NOT NULL DEFAULT 1,
      redundancy_enabled BOOLEAN NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE Libraries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      root_path TEXT NOT NULL,
      metadata_profile_id INTEGER NOT NULL,
      quality_profile_id INTEGER NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(metadata_profile_id) REFERENCES MetadataProfiles(id),
      FOREIGN KEY(quality_profile_id) REFERENCES quality_profiles(id)
    );
    CREATE TABLE LibraryArtists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_id INTEGER NOT NULL,
      artist_metadata_id INTEGER NOT NULL,
      policy TEXT NOT NULL DEFAULT 'all',
      credited_scope TEXT NOT NULL DEFAULT 'primary_only',
      path TEXT,
      library_origin TEXT NOT NULL DEFAULT 'user',
      metadata_status TEXT,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(library_id, artist_metadata_id)
    );
  `);
}

function withDb(run: (db: Database.Database) => void): void {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-library-settings-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    createMinimalLibraryTables(db);
    run(db);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

test("audio_quality maps onto stereo profile names", () => {
  assert.equal(stereoQualityProfileName("max"), "Max Quality");
  assert.equal(stereoQualityProfileName("high"), "High Quality");
  assert.equal(stereoQualityProfileName("normal"), "Normal Quality");
  assert.equal(stereoQualityProfileName("low"), "Low Quality");
});

test("Settings max selects Max Quality and can disable optional libraries", () => {
  withDb((db) => {
    const repo = new LibraryCurationRepository(db);
    repo.bootstrapDefaultLibraries(
      {
        stereoRoot: "/library/stereo",
        spatialRoot: "/library/spatial",
        videoRoot: "/library/video",
      },
      { audioQuality: "max", includeSpatial: false, includeVideos: false },
    );

    const stereo = db.prepare(`
      SELECT library.name, profile.name AS profile_name, library.enabled
      FROM Libraries library
      JOIN quality_profiles profile ON profile.id = library.quality_profile_id
      WHERE library.name = 'Stereo'
    `).get() as { name: string; profile_name: string; enabled: number };
    const spatial = db.prepare(`
      SELECT library.name, profile.name AS profile_name, library.enabled
      FROM Libraries library
      JOIN quality_profiles profile ON profile.id = library.quality_profile_id
      WHERE library.name = 'Spatial'
    `).get() as { name: string; profile_name: string; enabled: number };
    const video = db.prepare(`
      SELECT enabled FROM Libraries WHERE name = 'Video'
    `).get() as { enabled: number };

    assert.equal(stereo.profile_name, "Max Quality");
    assert.equal(Number(stereo.enabled), 1);
    assert.equal(spatial.profile_name, "Spatial");
    assert.equal(Number(spatial.enabled), 0);
    assert.equal(Number(video.enabled), 0);
  });
});

test("changing Settings updates Stereo profile and Spatial enabled without path rewrite", () => {
  withDb((db) => {
    const repo = new LibraryCurationRepository(db);
    repo.bootstrapDefaultLibraries(
      {
        stereoRoot: "/library/stereo",
        spatialRoot: "/library/spatial",
        videoRoot: "/library/video",
      },
      { audioQuality: "high", includeSpatial: false },
    );

    applyLibrarySettingsFromConfig(db, { audioQuality: "max", includeSpatial: true, includeVideos: true });

    const stereo = db.prepare(`
      SELECT profile.name AS profile_name
      FROM Libraries library
      JOIN quality_profiles profile ON profile.id = library.quality_profile_id
      WHERE library.name = 'Stereo'
    `).get() as { profile_name: string };
    const spatial = db.prepare(`
      SELECT enabled FROM Libraries WHERE name = 'Spatial'
    `).get() as { enabled: number };
    const video = db.prepare(`
      SELECT enabled FROM Libraries WHERE name = 'Video'
    `).get() as { enabled: number };

    assert.equal(stereo.profile_name, "Max Quality");
    assert.equal(Number(spatial.enabled), 1);
    assert.equal(Number(video.enabled), 1);

    // Re-bootstrap paths only: must not stomp Max → High.
    repo.bootstrapDefaultLibraries(
      {
        stereoRoot: "/library/stereo-new",
        spatialRoot: "/library/spatial-new",
        videoRoot: "/library/video-new",
      },
      { audioQuality: "max", includeSpatial: true, includeVideos: true },
    );
    const after = db.prepare(`
      SELECT library.root_path, profile.name AS profile_name
      FROM Libraries library
      JOIN quality_profiles profile ON profile.id = library.quality_profile_id
      WHERE library.name = 'Stereo'
    `).get() as { root_path: string; profile_name: string };
    assert.equal(after.profile_name, "Max Quality");
    assert.equal(after.root_path, "/library/stereo-new");
  });
});

test("ensureDefaultQualityProfiles is idempotent", () => {
  withDb((db) => {
    ensureDefaultQualityProfiles(db);
    ensureDefaultQualityProfiles(db);
    const count = (db.prepare(`SELECT COUNT(*) AS c FROM quality_profiles`).get() as { c: number }).c;
    assert.equal(count, 6);
  });
});

test("all stereo profiles share one ladder; only preferred max (cutoff) differs", () => {
  withDb((db) => {
    ensureDefaultQualityProfiles(db);
    const rows = db.prepare(`
      SELECT name, allowed_source_formats, preference_order, cutoff
      FROM quality_profiles
      WHERE name IN ('Max Quality', 'High Quality', 'Normal Quality', 'Low Quality')
      ORDER BY name
    `).all() as Array<{
      name: string;
      allowed_source_formats: string;
      preference_order: string;
      cutoff: string;
    }>;
    assert.equal(rows.length, 4);
    const sharedAllowed = '["hires-lossless","lossless","lossy"]';
    const sharedPreference = '["hires-lossless","lossless","lossy"]';
    for (const row of rows) {
      assert.equal(row.allowed_source_formats, sharedAllowed, `${row.name} allowlist`);
      assert.equal(row.preference_order, sharedPreference, `${row.name} preference`);
    }
    const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
    assert.equal(byName["Max Quality"].cutoff, "hires-lossless");
    assert.equal(byName["High Quality"].cutoff, "lossless");
    // Normal/Low: cutoff at lossy so Max/High/Normal tiers share one ranking band.
    assert.equal(byName["Normal Quality"].cutoff, "lossy");
    assert.equal(byName["Low Quality"].cutoff, "lossy");
  });
});

test("High Quality preserves native lossless instead of downconverting 24-bit to 16/44.1", () => {
  withDb((db) => {
    ensureDefaultQualityProfiles(db);
    const row = db.prepare(`
      SELECT output_format, transcode_policy, cutoff
      FROM quality_profiles
      WHERE name = 'High Quality'
    `).get() as { output_format: string; transcode_policy: string; cutoff: string };
    const output = JSON.parse(row.output_format);
    assert.equal(row.cutoff, "lossless");
    assert.equal(row.transcode_policy, "preserve");
    assert.equal(output.codec, "preserve");
    assert.equal(output.lossless, true);
    assert.equal(output.bitDepth, undefined);
    assert.equal(output.sampleRate, undefined);
  });
});

test("Normal and Low convert leftover lossless to Opus, not MP3", () => {
  withDb((db) => {
    ensureDefaultQualityProfiles(db);
    const rows = db.prepare(`
      SELECT name, output_format
      FROM quality_profiles
      WHERE name IN ('Normal Quality', 'Low Quality')
    `).all() as Array<{ name: string; output_format: string }>;
    const byName = Object.fromEntries(rows.map((row) => [row.name, JSON.parse(row.output_format)]));
    assert.equal(byName["Normal Quality"].codec, "opus");
    assert.equal(byName["Normal Quality"].bitrate, 160000);
    assert.equal(byName["Low Quality"].codec, "opus");
    assert.equal(byName["Low Quality"].bitrate, 96000);
  });
});
