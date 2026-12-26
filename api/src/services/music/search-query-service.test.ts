import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("search-query-service");
const { db, dbModule } = await openActiveSchemaDb();
const { runLocalSearch } = await import("./search-query-service.js");

before(() => {
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('search-artist', 'Search Artist') RETURNING id")
    .get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, metadata_status, metadata_last_checked_at)
    VALUES (?, ?, 'all', 'verified', CURRENT_TIMESTAMP)
  `).run(library.id, artist.id);
  const album = db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type, first_release_date)
    VALUES ('search-rg', 'search-artist', ?, 'Search Album', 'Album', '2024-01-01')
    RETURNING id
  `).get(artist.id) as { id: number };
  const edition = db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title, date)
    VALUES ('search-ed', 'search-rg', ?, 'search-artist', ?, 'Search Album', '2024-01-01')
    RETURNING id
  `).get(album.id, artist.id) as { id: number };
  db.prepare(`
    INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, reason, curation_version)
    VALUES (?, ?, 'manual', 1, 'test', 1)
  `).run(library.id, album.id);
  const libEdition = db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (?, ?, 'manual', 'test', 1)
    RETURNING id
  `).get(library.id, edition.id) as { id: number };

  const audioRec = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status)
    VALUES ('search-rec-audio', ?, 'search-artist', 'Shadowless Track', NULL, 0, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  const track = db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, medium_position, position, title, length_ms)
    VALUES ('search-track-1', 'search-ed', ?, 'search-rec-audio', ?, 1, 1, 'Shadowless Track', NULL)
    RETURNING id
  `).get(edition.id, audioRec.id) as { id: number };

  const provRel = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('tidal', 'release', 's-rel', 'Search Album') RETURNING id")
    .get() as { id: number };
  const provTrk = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms) VALUES ('tidal', 'track', 's-trk', 'Shadowless Track', 245000) RETURNING id")
    .get() as { id: number };
  const member = db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, 1) RETURNING id")
    .get(provRel.id, provTrk.id) as { id: number };
  const edMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1) RETURNING id
  `).get(provRel.id, edition.id) as { id: number };
  const trkMatch = db.prepare(`
    INSERT INTO ProviderTrackMatches (provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1) RETURNING id
  `).get(provTrk.id, member.id, edMatch.id, track.id, audioRec.id) as { id: number };
  const variant = db.prepare("INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, provider_quality_label, availability) VALUES (?, 'lossless', 'lossless', 'LOSSLESS', 'available') RETURNING id")
    .get(provTrk.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId: libEdition.id, provider: "tidal" }) as { id: number };
  const source = db.prepare("INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order) VALUES (?, ?, 'primary', 0) RETURNING id")
    .get(plan.id, edMatch.id) as { id: number };
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id, source_quality_snapshot)
    VALUES (?, ?, ?, ?, ?, '{"quality":"LOSSLESS"}')
  `).run(plan.id, track.id, source.id, trkMatch.id, variant.id);

  const mbVideo = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status, release_date)
    VALUES ('search-rec-vid-mb', ?, 'search-artist', 'Shadowless MB Video', 1, 'musicbrainz', NULL)
    RETURNING id
  `).get(artist.id) as { id: number };
  const mbVideoOffer = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, release_date)
    VALUES ('tidal', 'video', 's-vid-mb', 'Shadowless MB Video', '2024-06-01')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(mbVideoOffer.id, mbVideo.id);

  const catVideo = db.prepare(`
    INSERT INTO Recordings (artist_metadata_id, artist_mbid, title, is_video, metadata_status, release_date)
    VALUES (?, 'search-artist', 'Shadowless Catalog Video', 1, 'provider_catalog', NULL)
    RETURNING id
  `).get(artist.id) as { id: number };
  const catVideoOffer = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, release_date)
    VALUES ('tidal', 'video', 's-vid-cat', 'Shadowless Catalog Video', '2024-07-02')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(catVideoOffer.id, catVideo.id);
});

after(() => closeActiveSchemaDb(dbModule, tempDir));

test("runLocalSearch drops provider duration/date fallbacks on canonical rows and keeps them on provider_catalog videos", () => {
  const result = runLocalSearch({ query: "Shadowless", limit: 10, types: ["tracks", "videos"] });

  assert.equal(result.tracks.length, 1);
  assert.equal(result.tracks[0].duration, 0);

  const mbVideo = result.videos.find((video) => video.name === "Shadowless MB Video");
  const catVideo = result.videos.find((video) => video.name === "Shadowless Catalog Video");
  assert.ok(mbVideo, "expected canonical MB video in search results");
  assert.equal(mbVideo.release_date, null);
  assert.ok(catVideo, "expected provider_catalog video in search results");
  assert.equal(catVideo.release_date, "2024-07-02");
});
