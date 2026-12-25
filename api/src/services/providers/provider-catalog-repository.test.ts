import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createActiveSchema, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { ProviderCatalogRepository } from "./provider-catalog-repository.js";

prepareActiveSchemaEnv("provider-catalog");

async function fixture(run: (db: Database.Database, repository: ProviderCatalogRepository) => void): Promise<void> {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-provider-catalog-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    run(db, new ProviderCatalogRepository(db));
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

test("provider track identity is reused across distinct release memberships", async () => {
  await fixture((db, repository) => {
    const releaseA = repository.upsertItem({ provider: "tidal", entityType: "release", providerId: "a" });
    const releaseB = repository.upsertItem({ provider: "tidal", entityType: "release", providerId: "b" });
    const track = repository.upsertItem({ provider: "tidal", entityType: "track", providerId: "t1" });
    repository.replaceReleaseMembers(releaseA, [{ memberItemId: track, mediumPosition: 1, position: 1 }]);
    repository.replaceReleaseMembers(releaseB, [{ memberItemId: track, mediumPosition: 1, position: 3 }]);
    repository.replaceReleaseMembers(releaseA, [{ memberItemId: track, mediumPosition: 1, position: 2 }]);

    const rows = db.prepare(`
      SELECT provider_edition_item_id, member_item_id, position
      FROM ProviderEditionMembers
      ORDER BY provider_edition_item_id
    `).all();
    assert.deepEqual(rows, [
      { provider_edition_item_id: releaseA, member_item_id: track, position: 2 },
      { provider_edition_item_id: releaseB, member_item_id: track, position: 3 },
    ]);
  });
});

test("refreshing unchanged membership preserves row identity regardless of input order", async () => {
  await fixture((db, repository) => {
    const release = repository.upsertItem({
      provider: "tidal",
      entityType: "release",
      providerId: "release",
    });
    const first = repository.upsertItem({
      provider: "tidal",
      entityType: "track",
      providerId: "first",
    });
    const second = repository.upsertItem({
      provider: "tidal",
      entityType: "track",
      providerId: "second",
    });
    const original = repository.replaceReleaseMembers(release, [
      { memberItemId: first, mediumPosition: 1, position: 1 },
      { memberItemId: second, mediumPosition: 1, position: 2 },
    ]);
    const refreshed = repository.replaceReleaseMembers(release, [
      { memberItemId: second, mediumPosition: 1, position: 2 },
      { memberItemId: first, mediumPosition: 1, position: 1 },
    ]);

    assert.deepEqual(refreshed, [original[1], original[0]]);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM ProviderEditionMembers")
        .get() as { count: number }).count,
      2,
    );
  });
});

test("replaceReleaseMembers skips members whose ProviderItems row is missing", async () => {
  await fixture((db, repository) => {
    const release = repository.upsertItem({
      provider: "youtube-music",
      entityType: "release",
      providerId: "MPREb_missing-member",
    });
    const track = repository.upsertItem({
      provider: "youtube-music",
      entityType: "track",
      providerId: "real-track",
    });
    const ids = repository.replaceReleaseMembers(release, [
      { memberItemId: track, mediumPosition: 1, position: 1 },
      { memberItemId: 999999, mediumPosition: 1, position: 2 },
    ]);
    assert.deepEqual(ids, [ids[0]]);
    assert.equal(ids.length, 1);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM ProviderEditionMembers")
        .get() as { count: number }).count,
      1,
    );
  });
});

test("ordered provider credits preserve supplied role and join phrase without inference", async () => {
  await fixture((db, repository) => {
    const release = repository.upsertItem({ provider: "apple-music", entityType: "release", providerId: "r" });
    const first = repository.upsertItem({ provider: "apple-music", entityType: "artist", providerId: "a1" });
    const second = repository.upsertItem({ provider: "apple-music", entityType: "artist", providerId: "a2" });
    repository.replaceCredits(release, [
      { artistItemId: first, ordinal: 0, creditedName: "First", normalizedRole: "primary" },
      {
        artistItemId: second,
        ordinal: 1,
        creditedName: "Second",
        joinPhrase: " feat. ",
        normalizedRole: "featured",
        providerRole: "featured-artist",
      },
    ]);
    assert.deepEqual(db.prepare(`
      SELECT ordinal, credited_name, join_phrase, normalized_role, provider_role
      FROM ProviderItemCredits WHERE item_id = ? ORDER BY ordinal
    `).all(release), [
      { ordinal: 0, credited_name: "First", join_phrase: "", normalized_role: "primary", provider_role: null },
      {
        ordinal: 1,
        credited_name: "Second",
        join_phrase: " feat. ",
        normalized_role: "featured",
        provider_role: "featured-artist",
      },
    ]);
  });
});

test("one Apple item stores several library-selectable audio variants", async () => {
  await fixture((db, repository) => {
    const track = repository.upsertItem({ provider: "apple-music", entityType: "track", providerId: "song" });
    repository.replaceAudioVariants(track, [
      { variantKey: "stereo-lossless", qualityClass: "lossless", lossless: true },
      { variantKey: "stereo-hires", qualityClass: "hires-lossless", lossless: true, bitDepth: 24 },
      { variantKey: "atmos", qualityClass: "spatial", spatialFormat: "dolby-atmos" },
    ]);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM ProviderItems").get() as { count: number }).count,
      1,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM ProviderItemAudioVariants WHERE provider_item_id = ?")
        .get(track) as { count: number }).count,
      3,
    );
  });
});

test("refreshing an audio variant preserves the row identity held by acquisition provenance", async () => {
  await fixture((db, repository) => {
    const track = repository.upsertItem({ provider: "tidal", entityType: "track", providerId: "song" });
    const [originalId] = repository.replaceAudioVariants(track, [
      { variantKey: "lossless", qualityClass: "lossless", availability: "available", bitrate: 1_411 },
    ]);
    db.exec(`
      CREATE TABLE VariantConsumer (
        variant_id INTEGER NOT NULL REFERENCES ProviderItemAudioVariants(id)
      )
    `);
    db.prepare("INSERT INTO VariantConsumer (variant_id) VALUES (?)").run(originalId);

    const [refreshedId] = repository.replaceAudioVariants(track, [
      { variantKey: "lossless", qualityClass: "lossless", availability: "available", bitrate: 1_536 },
    ]);

    assert.equal(refreshedId, originalId);
    assert.deepEqual(db.prepare(`
      SELECT id, availability, bitrate
      FROM ProviderItemAudioVariants
      WHERE provider_item_id = ? AND variant_key = 'lossless'
    `).get(track), {
      id: originalId,
      availability: "available",
      bitrate: 1_536,
    });
  });
});

test("variants missing from a refresh are retired without deleting their provenance", async () => {
  await fixture((db, repository) => {
    const track = repository.upsertItem({ provider: "apple-music", entityType: "track", providerId: "song" });
    const [stereoId, spatialId] = repository.replaceAudioVariants(track, [
      { variantKey: "stereo-lossless", qualityClass: "lossless", availability: "available" },
      { variantKey: "atmos", qualityClass: "spatial", availability: "available" },
    ]);

    repository.replaceAudioVariants(track, [
      { variantKey: "stereo-lossless", qualityClass: "lossless", availability: "available" },
    ]);

    assert.deepEqual(db.prepare(`
      SELECT id, availability
      FROM ProviderItemAudioVariants
      WHERE provider_item_id = ?
      ORDER BY id
    `).all(track), [
      { id: stereoId, availability: "available" },
      { id: spatialId, availability: "unavailable" },
    ]);
  });
});

test("the same facts a second time write nothing, and a changed fact writes only that", async () => {
  await fixture((db, repository) => {
    const album = repository.upsertItem({ provider: "tidal", entityType: "release", providerId: "album" });
    const track = repository.upsertItem({ provider: "tidal", entityType: "track", providerId: "song" });
    const artist = repository.upsertItem({ provider: "tidal", entityType: "artist", providerId: "singer" });
    const store = (title: string) => {
      const before = db.prepare("SELECT total_changes()").pluck().get() as number;
      repository.replaceReleaseMembers(album, [{ memberItemId: track, mediumPosition: 1, position: 1, number: "1", contextualTitle: title }]);
      repository.replaceCredits(track, [{ artistItemId: artist, ordinal: 0, creditedName: "Singer", normalizedRole: "primary" }]);
      const ids = repository.replaceAudioVariants(track, [{ variantKey: "LOSSLESS", qualityClass: "lossless", availability: "available" }]);
      return { ids, written: (db.prepare("SELECT total_changes()").pluck().get() as number) - before };
    };

    const first = store("Song");
    assert.equal(first.written, 3);
    assert.deepEqual(store("Song"), { ids: first.ids, written: 0 });
    assert.deepEqual(store("Song (live)"), { ids: first.ids, written: 1 });
    assert.equal(db.prepare("SELECT contextual_title FROM ProviderEditionMembers").pluck().get(), "Song (live)");
  });
});
