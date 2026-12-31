import {
  expectArray,
  expectBoolean,
  expectIdentifierString,
  expectNullableString,
  expectNumber,
  expectOneOf,
  expectOptionalBoolean,
  expectOptionalNumber,
  expectOptionalString,
  expectRecord,
  expectString,
} from "./runtime.js";
import type { LibraryFileContract } from "./media.js";

const ARTIST_POLICY_VALUES = ["all", "new", "none"] as const;

export interface ArtistLibraryMembershipContract {
  id: number;
  library_id: number;
  library_name: string;
  root_path: string;
  policy: "all" | "new" | "none";
  path: string | null;
  library_origin: string;
  metadata_status: string | null;
  metadata_last_checked_at: string | null;
  added_at: string;
}

export interface ArtistContract {
  id: string;
  name: string;
  picture?: string | null;
  cover_image_url?: string | null;
  is_monitored: boolean;
  /** MusicBrainz: "ended" for a band that split up or an artist who died. */
  status?: string | null;
  /** What the library adds by itself. Null when not in any library; `none` keeps what is there. */
  policy?: "all" | "new" | "none" | null;
  /** Exact per-library artist state. Singular policy is null when memberships differ. */
  memberships?: ArtistLibraryMembershipContract[];
  last_scanned: string | null;
  user_date_added?: string | null;
  size_on_disk?: number;
  album_count?: number;
  monitored_album_count?: number;
  downloaded_album_count?: number;
  track_count?: number;
  monitored_track_count?: number;
  track_file_count?: number;
  video_count?: number;
  /** MusicBrainz: Person, Group, Orchestra. */
  type?: string | null;
  popularity?: number;
  bio?: string | null;
  biography?: string | null;
  downloaded?: number;
  is_downloaded?: boolean;
}

export interface RejectedOfferContract {
  id: number;
  editionMbid: string;
  editionTitle: string;
  provider: string;
  providerId: string;
  providerTitle: string | null;
  providerVersion: string | null;
  providerUrl: string | null;
  availability: string;
  relation: string;
  decisionSource: "automatic" | "manual";
  confidence: number;
  method: string;
  reason: string;
  matchedTrackCount: number;
  sourceTrackCount: number;
  targetTrackCount: number;
  evidence: Record<string, unknown> | null;
  updatedAt: string;
}

export interface CurationOutcomeContract {
  libraryId: number;
  libraryName: string;
  outcome: "replaced" | "waiting";
  replacementTitle: string | null;
  covered: number | null;
  total: number | null;
  updatedAt: string;
}

export interface AlbumContract {
  id: string;
  title: string;
  cover_id?: string | null;
  cover?: string | null;
  cover_art_url?: string | null;
  provider_cover_id?: string | null;
  release_date?: string | null;
  type?: string;
  album_type?: string;
  quality?: string | null;
  popularity?: number;
  stereo_provider?: string | null;
  stereo_provider_id?: string | null;
  /** Human-facing provider permalink for the selected stereo offer. */
  stereo_provider_url?: string | null;
  stereo_quality?: string | null;
  stereo_match_status?: string | null;
  stereo_plan_relation?: string | null;
  stereo_plan_composition?: string | null;
  stereo_plan_coverage?: number | null;
  stereo_plan_target_track_count?: number | null;
  stereo_release_mbid?: string | null;
  spatial_provider?: string | null;
  spatial_provider_id?: string | null;
  /** Human-facing provider permalink for the selected spatial offer. */
  spatial_provider_url?: string | null;
  spatial_quality?: string | null;
  spatial_match_status?: string | null;
  spatial_plan_relation?: string | null;
  spatial_plan_composition?: string | null;
  spatial_plan_coverage?: number | null;
  spatial_plan_target_track_count?: number | null;
  spatial_release_mbid?: string | null;
  selected_provider?: string | null;
  selected_provider_id?: string | null;
  selected_release_mbid?: string | null;
  review?: string | null;
  review_text?: string | null;
  review_source?: string | null;
  review_last_updated?: string | null;
  source?: string;
  is_monitored: boolean;
  is_downloaded: boolean;
  downloaded?: number;
  /** Tracks present on disk for the selected slot release(s). */
  track_file_count?: number;
  /** Expected track count on the selected slot release(s). */
  track_count?: number;
  artist_id: string;
  artist_name: string;
  album_artists?: Array<{
    id: string;
    name: string;
    join_phrase: string;
    picture?: string | null;
    cover_image_url?: string | null;
  }>;
  include_in_monitoring?: number;
  excluded_reason?: string | null;
  filtered_out?: number;
  filtered_reason?: string | null;
  redundant_of?: string | null;
  redundant?: string | null;
  monitored_lock: boolean;
  /** Album-page status. Null when there is nothing to say. */
  decision_label?: string | null;
  /** Set when the user can hand the album back to the active monitoring mode. */
  decision_action?: "back_to_automatic" | null;
  /** Rejected provider edition matches for this release group, newest first. */
  rejectedOffers?: RejectedOfferContract[];
  /** Per-library curation outcomes when automatic curation is enabled. */
  curationOutcomes?: CurationOutcomeContract[];
  filter_locked?: number;
  module?: string;
  group_type?: string;
  files?: LibraryFileContract[];
}

export interface VideoContract {
  id: string;
  title: string;
  duration: number;
  release_date?: string | null;
  version?: string | null;
  explicit?: boolean;
  quality?: string | null;
  /** Preferred provider offer for preview/download from a grouped video row. */
  provider?: string | null;
  provider_id?: string | null;
  /** Every provider contributing an offer to this canonical video. */
  providers?: string[];
  /** Provider-specific offers retained after canonical cross-provider grouping. */
  provider_offers?: VideoListProviderOfferContract[];
  cover?: string | null;
  cover_id?: string | null;
  cover_art_url?: string | null;
  url?: string | null;
  path?: string | null;
  artist_id: string;
  artist_name?: string;
  is_monitored: boolean;
  monitored_lock: boolean;
  downloaded?: boolean;
  is_downloaded: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface VideoListProviderOfferContract {
  provider: string;
  provider_id: string;
  quality: string | null;
  url?: string | null;
}

export interface LibraryStatsBucketContract {
  monitored: number;
  downloaded: number;
}

export interface LibraryStatsFilesContract {
  total: number;
  totalSizeBytes: number;
}

export interface LibraryStatsContract {
  artists: LibraryStatsBucketContract;
  albums: LibraryStatsBucketContract;
  tracks: LibraryStatsBucketContract;
  videos: LibraryStatsBucketContract;
  files?: LibraryStatsFilesContract;
}

export interface PaginatedListResponseContract<T> {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface SearchResultContract {
  id: string;
  name: string;
  type: "artist" | "album" | "track" | "video";
  subtitle?: string | null;
  imageId?: string | null;
  monitored: boolean;
  in_library: boolean;
  quality?: string | null;
  explicit?: boolean;
  duration?: number;
  release_date?: string | null;
}

export interface SearchResultsContract {
  artists: SearchResultContract[];
  albums: SearchResultContract[];
  tracks: SearchResultContract[];
  videos: SearchResultContract[];
}

export interface SearchResponseContract {
  success: boolean;
  results: SearchResultsContract;
}

export type ArtistsListResponseContract = PaginatedListResponseContract<ArtistContract>;
export type AlbumsListResponseContract = PaginatedListResponseContract<AlbumContract>;
export type VideosListResponseContract = PaginatedListResponseContract<VideoContract>;

function parseArtistContract(value: unknown, index: number): ArtistContract {
  const label = `artists[${index}]`;
  const record = expectRecord(value, label);
  const policy = record.policy === undefined
    ? undefined
    : record.policy === null
      ? null
      : expectOneOf(record.policy, ARTIST_POLICY_VALUES, `${label}.policy`);
  const memberships = record.memberships === undefined
    ? undefined
    : expectArray(record.memberships, `${label}.memberships`, (entry, membershipIndex) => {
      const membershipLabel = `${label}.memberships[${membershipIndex}]`;
      const membership = expectRecord(entry, membershipLabel);
      return {
        id: expectNumber(membership.id, `${membershipLabel}.id`),
        library_id: expectNumber(membership.library_id, `${membershipLabel}.library_id`),
        library_name: expectString(membership.library_name, `${membershipLabel}.library_name`),
        root_path: expectString(membership.root_path, `${membershipLabel}.root_path`),
        policy: expectOneOf(membership.policy, ARTIST_POLICY_VALUES, `${membershipLabel}.policy`),
        path: expectNullableString(membership.path, `${membershipLabel}.path`) ?? null,
        library_origin: expectString(membership.library_origin, `${membershipLabel}.library_origin`),
        metadata_status: expectNullableString(membership.metadata_status, `${membershipLabel}.metadata_status`) ?? null,
        metadata_last_checked_at: expectNullableString(
          membership.metadata_last_checked_at,
          `${membershipLabel}.metadata_last_checked_at`,
        ) ?? null,
        added_at: expectString(membership.added_at, `${membershipLabel}.added_at`),
      };
    });
  return {
    id: expectIdentifierString(record.id, `${label}.id`),
    name: expectString(record.name, `${label}.name`),
    picture: expectNullableString(record.picture, `${label}.picture`),
    cover_image_url: expectNullableString(record.cover_image_url, `${label}.cover_image_url`),
    is_monitored: expectBoolean(record.is_monitored, `${label}.is_monitored`),
    status: expectNullableString(record.status, `${label}.status`),
    policy,
    memberships,
    last_scanned: expectNullableString(record.last_scanned, `${label}.last_scanned`) ?? null,
    user_date_added: expectNullableString(record.user_date_added, `${label}.user_date_added`),
    size_on_disk: expectOptionalNumber(record.size_on_disk, `${label}.size_on_disk`),
    album_count: expectOptionalNumber(record.album_count, `${label}.album_count`),
    monitored_album_count: expectOptionalNumber(record.monitored_album_count, `${label}.monitored_album_count`),
    downloaded_album_count: expectOptionalNumber(record.downloaded_album_count, `${label}.downloaded_album_count`),
    track_count: expectOptionalNumber(record.track_count, `${label}.track_count`),
    monitored_track_count: expectOptionalNumber(record.monitored_track_count, `${label}.monitored_track_count`),
    track_file_count: expectOptionalNumber(record.track_file_count, `${label}.track_file_count`),
    video_count: expectOptionalNumber(record.video_count, `${label}.video_count`),
    type: expectNullableString(record.type, `${label}.type`),
    popularity: expectOptionalNumber(record.popularity, `${label}.popularity`),
    bio: expectNullableString(record.bio, `${label}.bio`),
    biography: expectNullableString(record.biography, `${label}.biography`),
    downloaded: expectOptionalNumber(record.downloaded, `${label}.downloaded`),
    is_downloaded: expectOptionalBoolean(record.is_downloaded, `${label}.is_downloaded`),
  };
}

export function parseAlbumContract(value: unknown, index: number): AlbumContract {
  const label = `albums[${index}]`;
  const record = expectRecord(value, label);
  return {
    id: expectIdentifierString(record.id, `${label}.id`),
    title: expectString(record.title, `${label}.title`),
    cover_id: expectNullableString(record.cover_id, `${label}.cover_id`),
    cover: expectNullableString(record.cover, `${label}.cover`),
    cover_art_url: expectNullableString(record.cover_art_url, `${label}.cover_art_url`),
    provider_cover_id: expectNullableString(record.provider_cover_id, `${label}.provider_cover_id`),
    release_date: expectNullableString(record.release_date, `${label}.release_date`),
    type: expectOptionalString(record.type, `${label}.type`),
    album_type: expectOptionalString(record.album_type, `${label}.album_type`),
    quality: expectNullableString(record.quality, `${label}.quality`),
    popularity: expectOptionalNumber(record.popularity, `${label}.popularity`),
    stereo_provider: expectOptionalString(record.stereo_provider, `${label}.stereo_provider`) ?? null,
    stereo_provider_id: expectOptionalString(record.stereo_provider_id, `${label}.stereo_provider_id`) ?? null,
    stereo_provider_url: expectNullableString(record.stereo_provider_url, `${label}.stereo_provider_url`) ?? null,
    stereo_quality: expectOptionalString(record.stereo_quality, `${label}.stereo_quality`) ?? null,
    stereo_match_status: expectOptionalString(record.stereo_match_status, `${label}.stereo_match_status`) ?? null,
    stereo_plan_relation: expectOptionalString(record.stereo_plan_relation, `${label}.stereo_plan_relation`) ?? null,
    stereo_plan_composition: expectOptionalString(record.stereo_plan_composition, `${label}.stereo_plan_composition`) ?? null,
    stereo_plan_coverage: expectOptionalNumber(record.stereo_plan_coverage, `${label}.stereo_plan_coverage`) ?? null,
    stereo_plan_target_track_count: expectOptionalNumber(record.stereo_plan_target_track_count, `${label}.stereo_plan_target_track_count`) ?? null,
    stereo_release_mbid: expectOptionalString(record.stereo_release_mbid, `${label}.stereo_release_mbid`) ?? null,
    spatial_provider: expectOptionalString(record.spatial_provider, `${label}.spatial_provider`) ?? null,
    spatial_provider_id: expectOptionalString(record.spatial_provider_id, `${label}.spatial_provider_id`) ?? null,
    spatial_provider_url: expectNullableString(record.spatial_provider_url, `${label}.spatial_provider_url`) ?? null,
    spatial_quality: expectOptionalString(record.spatial_quality, `${label}.spatial_quality`) ?? null,
    spatial_match_status: expectOptionalString(record.spatial_match_status, `${label}.spatial_match_status`) ?? null,
    spatial_plan_relation: expectOptionalString(record.spatial_plan_relation, `${label}.spatial_plan_relation`) ?? null,
    spatial_plan_composition: expectOptionalString(record.spatial_plan_composition, `${label}.spatial_plan_composition`) ?? null,
    spatial_plan_coverage: expectOptionalNumber(record.spatial_plan_coverage, `${label}.spatial_plan_coverage`) ?? null,
    spatial_plan_target_track_count: expectOptionalNumber(record.spatial_plan_target_track_count, `${label}.spatial_plan_target_track_count`) ?? null,
    spatial_release_mbid: expectOptionalString(record.spatial_release_mbid, `${label}.spatial_release_mbid`) ?? null,
    selected_provider: expectOptionalString(record.selected_provider, `${label}.selected_provider`) ?? null,
    selected_provider_id: expectOptionalString(record.selected_provider_id, `${label}.selected_provider_id`) ?? null,
    selected_release_mbid: expectOptionalString(record.selected_release_mbid, `${label}.selected_release_mbid`) ?? null,
    review: expectNullableString(record.review, `${label}.review`),
    review_text: expectNullableString(record.review_text, `${label}.review_text`),
    review_source: expectNullableString(record.review_source, `${label}.review_source`),
    review_last_updated: expectNullableString(record.review_last_updated, `${label}.review_last_updated`),
    source: expectOptionalString(record.source, `${label}.source`),
    is_monitored: expectBoolean(record.is_monitored, `${label}.is_monitored`),
    is_downloaded: expectBoolean(record.is_downloaded, `${label}.is_downloaded`),
    downloaded: expectOptionalNumber(record.downloaded, `${label}.downloaded`),
    track_file_count: expectOptionalNumber(record.track_file_count, `${label}.track_file_count`),
    track_count: expectOptionalNumber(record.track_count, `${label}.track_count`),
    artist_id: expectIdentifierString(record.artist_id, `${label}.artist_id`),
    artist_name: expectString(record.artist_name, `${label}.artist_name`),
    album_artists: record.album_artists === undefined
      ? undefined
      : expectArray(record.album_artists, `${label}.album_artists`, (artist, artistIndex) => {
          const artistRecord = expectRecord(artist, `${label}.album_artists[${artistIndex}]`);
          return {
            id: expectIdentifierString(artistRecord.id, `${label}.album_artists[${artistIndex}].id`),
            name: expectString(artistRecord.name, `${label}.album_artists[${artistIndex}].name`),
            join_phrase: expectString(artistRecord.join_phrase, `${label}.album_artists[${artistIndex}].join_phrase`),
            picture: expectNullableString(artistRecord.picture, `${label}.album_artists[${artistIndex}].picture`),
            cover_image_url: expectNullableString(artistRecord.cover_image_url, `${label}.album_artists[${artistIndex}].cover_image_url`),
          };
        }),
    include_in_monitoring: expectOptionalNumber(record.include_in_monitoring, `${label}.include_in_monitoring`),
    excluded_reason: expectNullableString(record.excluded_reason, `${label}.excluded_reason`),
    filtered_out: expectOptionalNumber(record.filtered_out, `${label}.filtered_out`),
    filtered_reason: expectNullableString(record.filtered_reason, `${label}.filtered_reason`),
    redundant_of: expectNullableString(record.redundant_of, `${label}.redundant_of`),
    redundant: expectNullableString(record.redundant, `${label}.redundant`),
    monitored_lock: expectOptionalBoolean(record.monitored_lock, `${label}.monitored_lock`) ?? false,
    decision_label: expectOptionalString(record.decision_label, `${label}.decision_label`) ?? null,
    decision_action: record.decision_action == null
      ? null
      : expectString(record.decision_action, `${label}.decision_action`) === "back_to_automatic"
        ? "back_to_automatic"
        : null,
    rejectedOffers: record.rejectedOffers === undefined
      ? undefined
      : expectArray(record.rejectedOffers, `${label}.rejectedOffers`, (entry, offerIndex) => {
          const offerLabel = `${label}.rejectedOffers[${offerIndex}]`;
          const offer = expectRecord(entry, offerLabel);
          const rawEvidence = offer.evidence;
          const evidence = rawEvidence != null && typeof rawEvidence === "object" && !Array.isArray(rawEvidence)
            ? rawEvidence as Record<string, unknown>
            : null;
          return {
            id: expectNumber(offer.id, `${offerLabel}.id`),
            editionMbid: expectString(offer.editionMbid, `${offerLabel}.editionMbid`),
            editionTitle: expectString(offer.editionTitle, `${offerLabel}.editionTitle`),
            provider: expectString(offer.provider, `${offerLabel}.provider`),
            providerId: expectIdentifierString(offer.providerId, `${offerLabel}.providerId`),
            providerTitle: expectNullableString(offer.providerTitle, `${offerLabel}.providerTitle`) ?? null,
            providerVersion: expectNullableString(offer.providerVersion, `${offerLabel}.providerVersion`) ?? null,
            providerUrl: expectNullableString(offer.providerUrl, `${offerLabel}.providerUrl`) ?? null,
            availability: expectString(offer.availability, `${offerLabel}.availability`),
            relation: expectString(offer.relation, `${offerLabel}.relation`),
            decisionSource: expectOneOf(offer.decisionSource, ["automatic", "manual"] as const, `${offerLabel}.decisionSource`),
            confidence: expectNumber(offer.confidence, `${offerLabel}.confidence`),
            method: expectString(offer.method, `${offerLabel}.method`),
            reason: expectString(offer.reason, `${offerLabel}.reason`),
            matchedTrackCount: expectNumber(offer.matchedTrackCount, `${offerLabel}.matchedTrackCount`),
            sourceTrackCount: expectNumber(offer.sourceTrackCount, `${offerLabel}.sourceTrackCount`),
            targetTrackCount: expectNumber(offer.targetTrackCount, `${offerLabel}.targetTrackCount`),
            evidence,
            updatedAt: expectString(offer.updatedAt, `${offerLabel}.updatedAt`),
          };
        }),
    curationOutcomes: record.curationOutcomes === undefined
      ? undefined
      : expectArray(record.curationOutcomes, `${label}.curationOutcomes`, (entry, outcomeIndex) => {
          const outcomeLabel = `${label}.curationOutcomes[${outcomeIndex}]`;
          const outcome = expectRecord(entry, outcomeLabel);
          return {
            libraryId: expectNumber(outcome.libraryId, `${outcomeLabel}.libraryId`),
            libraryName: expectString(outcome.libraryName, `${outcomeLabel}.libraryName`),
            outcome: expectOneOf(outcome.outcome, ["replaced", "waiting"] as const, `${outcomeLabel}.outcome`),
            replacementTitle: expectNullableString(outcome.replacementTitle, `${outcomeLabel}.replacementTitle`) ?? null,
            covered: outcome.covered == null ? null : expectNumber(outcome.covered, `${outcomeLabel}.covered`),
            total: outcome.total == null ? null : expectNumber(outcome.total, `${outcomeLabel}.total`),
            updatedAt: expectString(outcome.updatedAt, `${outcomeLabel}.updatedAt`),
          };
        }),
    filter_locked: expectOptionalNumber(record.filter_locked, `${label}.filter_locked`),
    module: expectOptionalString(record.module, `${label}.module`),
    group_type: expectOptionalString(record.group_type, `${label}.group_type`),
  };
}

function parseVideoContract(value: unknown, index: number): VideoContract {
  const label = `videos[${index}]`;
  const record = expectRecord(value, label);
  return {
    id: expectIdentifierString(record.id, `${label}.id`),
    title: expectString(record.title, `${label}.title`),
    duration: expectNumber(record.duration, `${label}.duration`),
    release_date: expectNullableString(record.release_date, `${label}.release_date`),
    version: expectNullableString(record.version, `${label}.version`),
    explicit: expectOptionalBoolean(record.explicit, `${label}.explicit`),
    quality: expectNullableString(record.quality, `${label}.quality`),
    provider: expectNullableString(record.provider, `${label}.provider`) ?? null,
    provider_id: expectNullableString(record.provider_id, `${label}.provider_id`) ?? null,
    providers: record.providers === undefined
      ? undefined
      : expectArray(record.providers, `${label}.providers`, (provider, providerIndex) =>
          expectString(provider, `${label}.providers[${providerIndex}]`)),
    provider_offers: record.provider_offers === undefined
      ? undefined
      : expectArray(record.provider_offers, `${label}.provider_offers`, (offer, offerIndex) => {
          const offerLabel = `${label}.provider_offers[${offerIndex}]`;
          const offerRecord = expectRecord(offer, offerLabel);
          return {
            provider: expectString(offerRecord.provider, `${offerLabel}.provider`),
            provider_id: expectString(offerRecord.provider_id, `${offerLabel}.provider_id`),
            quality: expectNullableString(offerRecord.quality, `${offerLabel}.quality`) ?? null,
            url: expectNullableString(offerRecord.url, `${offerLabel}.url`) ?? null,
          };
        }),
    cover: expectNullableString(record.cover, `${label}.cover`),
    cover_id: expectNullableString(record.cover_id, `${label}.cover_id`),
    cover_art_url: expectNullableString(record.cover_art_url, `${label}.cover_art_url`),
    url: expectNullableString(record.url, `${label}.url`),
    path: expectNullableString(record.path, `${label}.path`),
    artist_id: expectIdentifierString(record.artist_id, `${label}.artist_id`),
    artist_name: expectOptionalString(record.artist_name, `${label}.artist_name`),
    is_monitored: expectBoolean(record.is_monitored, `${label}.is_monitored`),
    monitored_lock: expectOptionalBoolean(record.monitored_lock, `${label}.monitored_lock`) ?? false,
    downloaded: expectOptionalBoolean(record.downloaded, `${label}.downloaded`),
    is_downloaded: expectBoolean(record.is_downloaded, `${label}.is_downloaded`),
    created_at: expectOptionalString(record.created_at, `${label}.created_at`),
    updated_at: expectOptionalString(record.updated_at, `${label}.updated_at`),
  };
}

function parsePaginatedListResponseContract<T>(
  value: unknown,
  label: string,
  parseItem: (item: unknown, index: number) => T,
): PaginatedListResponseContract<T> {
  const record = expectRecord(value, label);
  return {
    items: expectArray(record.items, `${label}.items`, parseItem),
    limit: expectNumber(record.limit, `${label}.limit`),
    offset: expectNumber(record.offset, `${label}.offset`),
    hasMore: expectBoolean(record.hasMore, `${label}.hasMore`),
  };
}

function parseLibraryStatsBucketContract(value: unknown, label: string): LibraryStatsBucketContract {
  const record = expectRecord(value, label);
  return {
    monitored: expectNumber(record.monitored, `${label}.monitored`),
    downloaded: expectNumber(record.downloaded, `${label}.downloaded`),
  };
}

function parseLibraryStatsFilesContract(value: unknown, label: string): LibraryStatsFilesContract {
  const record = expectRecord(value, label);
  return {
    total: expectNumber(record.total, `${label}.total`),
    totalSizeBytes: expectNumber(record.totalSizeBytes, `${label}.totalSizeBytes`),
  };
}

function parseSearchResultContract(value: unknown, index: number, bucket: keyof SearchResultsContract): SearchResultContract {
  const label = `search.results.${bucket}[${index}]`;
  const record = expectRecord(value, label);
  return {
    id: expectIdentifierString(record.id, `${label}.id`),
    name: expectString(record.name, `${label}.name`),
    type: record.type === "artist" || record.type === "album" || record.type === "track" || record.type === "video"
      ? record.type
      : (() => {
        throw new Error(`${label}.type must be one of: artist, album, track, video`);
      })(),
    subtitle: expectNullableString(record.subtitle, `${label}.subtitle`),
    imageId: expectNullableString(record.imageId, `${label}.imageId`),
    monitored: expectBoolean(record.monitored, `${label}.monitored`),
    in_library: expectBoolean(record.in_library, `${label}.in_library`),
    quality: expectNullableString(record.quality, `${label}.quality`),
    explicit: expectOptionalBoolean(record.explicit, `${label}.explicit`),
    duration: expectOptionalNumber(record.duration, `${label}.duration`),
    release_date: expectNullableString(record.release_date, `${label}.release_date`),
  };
}

export function parseArtistsListResponseContract(value: unknown): ArtistsListResponseContract {
  return parsePaginatedListResponseContract(value, "artists", parseArtistContract);
}

export function parseAlbumsListResponseContract(value: unknown): AlbumsListResponseContract {
  return parsePaginatedListResponseContract(value, "albums", parseAlbumContract);
}

export function parseVideosListResponseContract(value: unknown): VideosListResponseContract {
  return parsePaginatedListResponseContract(value, "videos", parseVideoContract);
}

export function parseLibraryStatsContract(value: unknown): LibraryStatsContract {
  const record = expectRecord(value, "libraryStats");
  return {
    artists: parseLibraryStatsBucketContract(record.artists, "libraryStats.artists"),
    albums: parseLibraryStatsBucketContract(record.albums, "libraryStats.albums"),
    tracks: parseLibraryStatsBucketContract(record.tracks, "libraryStats.tracks"),
    videos: parseLibraryStatsBucketContract(record.videos, "libraryStats.videos"),
    files: record.files === undefined ? undefined : parseLibraryStatsFilesContract(record.files, "libraryStats.files"),
  };
}

export function parseSearchResponseContract(value: unknown): SearchResponseContract {
  const record = expectRecord(value, "search");
  const results = expectRecord(record.results, "search.results");

  return {
    success: expectBoolean(record.success, "search.success"),
    results: {
      artists: expectArray(results.artists, "search.results.artists", (item, index) =>
        parseSearchResultContract(item, index, "artists")),
      albums: expectArray(results.albums, "search.results.albums", (item, index) =>
        parseSearchResultContract(item, index, "albums")),
      tracks: expectArray(results.tracks, "search.results.tracks", (item, index) =>
        parseSearchResultContract(item, index, "tracks")),
      videos: expectArray(results.videos, "search.results.videos", (item, index) =>
        parseSearchResultContract(item, index, "videos")),
    },
  };
}

export {
  parseArtistContract,
  parseSearchResultContract,
  parseVideoContract,
};
