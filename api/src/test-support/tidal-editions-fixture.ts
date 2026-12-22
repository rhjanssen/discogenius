import type Database from "better-sqlite3";
import { PROVIDER_TRACK_MATCHER_VERSION } from "../services/music/provider-track-matcher.js";

/**
 * An artist outside the library with one album per edition id, each on TIDAL.
 * Edition 101 belongs to album 1 (`group-1`), 102 to album 2, and so on.
 */
export function seedArtistWithTidalEditions(db: Database.Database, artistMbid: string, editionIds: readonly number[]): void {
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, 'Bastille')").run(artistMbid);
  for (const editionId of editionIds) {
    const albumId = editionId - 100;
    db.prepare(`
      INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type)
      VALUES (?, ?, 1, ?, ?, 'Album')
    `).run(albumId, `group-${albumId}`, artistMbid, `Album ${albumId}`);
    db.prepare(`
      INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title, status, media_count)
      VALUES (?, ?, ?, ?, ?, ?, 'Official', 1)
    `).run(editionId, `edition-${editionId}`, albumId, `group-${albumId}`, artistMbid, `Album ${albumId}`);
    db.prepare("INSERT INTO Recordings (id, mbid, title) VALUES (?, ?, ?)")
      .run(editionId, `recording-${editionId}`, `Song ${albumId}`);
    db.prepare(`
      INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, recording_mbid, release_mbid, medium_position, position, title)
      VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
    `).run(editionId, `track-${editionId}`, editionId, editionId, `recording-${editionId}`, `edition-${editionId}`, `Song ${albumId}`);

    db.prepare(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, availability)
      VALUES (?, 'tidal', 'release', ?, 'available')
    `).run(10_000 + editionId, `release-${editionId}`);
    db.prepare(`
      INSERT INTO ProviderEditionMatches (
        id, provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence,
        method, matcher_version, matched_track_count, source_track_count, target_track_count,
        source_coverage, target_coverage
      ) VALUES (?, ?, ?, 'exact', 'accepted', 'automatic', 1, 'fixture', 1, 1, 1, 1, 1, 1)
    `).run(20_000 + editionId, 10_000 + editionId, editionId);
    db.prepare(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, availability)
      VALUES (?, 'tidal', 'track', ?, 'available')
    `).run(30_000 + editionId, `track-${editionId}`);
    db.prepare(`
      INSERT INTO ProviderEditionMembers (id, provider_edition_item_id, member_item_id, medium_position, position)
      VALUES (?, ?, ?, 1, 1)
    `).run(40_000 + editionId, 10_000 + editionId, 30_000 + editionId);
    db.prepare(`
      INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, availability)
      VALUES (?, ?, 'lossless', 'lossless', 'available')
    `).run(60_000 + editionId, 30_000 + editionId);
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
        recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'fixture', ${PROVIDER_TRACK_MATCHER_VERSION})
    `).run(50_000 + editionId, 30_000 + editionId, 40_000 + editionId, 20_000 + editionId, editionId, editionId);
  }
}
