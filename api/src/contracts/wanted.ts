import {
  expectArray,
  expectBoolean,
  expectNullableString,
  expectNumber,
  expectOneOf,
  expectRecord,
  expectString,
} from "./runtime.js";

/**
 * Why a monitored edition still misses tracks. The first that applies, in this order.
 * - `downloading`, `queued`: already on its way.
 * - `failed`: the last download of its current source failed.
 * - `unavailable`: no connected provider offers any of the missing tracks.
 * - `available`: a provider has it, and nothing is queued.
 */
export const MISSING_REASONS = ["downloading", "queued", "failed", "unavailable", "available"] as const;
export type MissingReason = typeof MISSING_REASONS[number];

export interface MissingEditionContract {
  /** The monitored edition in its library. */
  id: number;
  albumId: string;
  title: string;
  /** Set when the edition is called something else than the album. */
  editionTitle: string | null;
  artistName: string | null;
  cover: string | null;
  releaseDate: string | null;
  libraryName: string;
  slot: "stereo" | "spatial";
  totalTracks: number;
  missingTracks: number;
  /** The missing tracks a connected provider offers. */
  availableTracks: number;
  reason: MissingReason;
  provider: string | null;
  error: string | null;
}

export interface MissingEditionsResponseContract {
  items: MissingEditionContract[];
  hasMore: boolean;
  /** Where the next page starts. It counts complete editions too, so it is not the number of items. */
  nextOffset: number;
}

export function parseMissingEditionsResponseContract(value: unknown): MissingEditionsResponseContract {
  const record = expectRecord(value, "missing editions");
  return {
    items: expectArray(record.items, "missing.items", (item, index) => {
      const label = `missing.items[${index}]`;
      const row = expectRecord(item, label);
      return {
        id: expectNumber(row.id, `${label}.id`),
        albumId: expectString(row.albumId, `${label}.albumId`),
        title: expectString(row.title, `${label}.title`),
        editionTitle: expectNullableString(row.editionTitle, `${label}.editionTitle`) ?? null,
        artistName: expectNullableString(row.artistName, `${label}.artistName`) ?? null,
        cover: expectNullableString(row.cover, `${label}.cover`) ?? null,
        releaseDate: expectNullableString(row.releaseDate, `${label}.releaseDate`) ?? null,
        libraryName: expectString(row.libraryName, `${label}.libraryName`),
        slot: expectOneOf(row.slot, ["stereo", "spatial"] as const, `${label}.slot`),
        totalTracks: expectNumber(row.totalTracks, `${label}.totalTracks`),
        missingTracks: expectNumber(row.missingTracks, `${label}.missingTracks`),
        availableTracks: expectNumber(row.availableTracks, `${label}.availableTracks`),
        reason: expectOneOf(row.reason, MISSING_REASONS, `${label}.reason`),
        provider: expectNullableString(row.provider, `${label}.provider`) ?? null,
        error: expectNullableString(row.error, `${label}.error`) ?? null,
      };
    }),
    hasMore: expectBoolean(record.hasMore, "missing.hasMore"),
    nextOffset: expectNumber(record.nextOffset, "missing.nextOffset"),
  };
}
