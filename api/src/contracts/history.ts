import {
  expectArray,
  expectBoolean,
  expectNullableString,
  expectNumber,
  expectOneOf,
  expectRecord,
  expectString,
} from "./runtime.js";

export const FILE_HISTORY_EVENTS = ["imported", "renamed", "deleted"] as const;
export type FileHistoryEvent = typeof FILE_HISTORY_EVENTS[number];

export interface FileHistoryItemContract {
  id: number;
  event: FileHistoryEvent;
  title: string | null;
  /** Where the file is now, or where it was when it was deleted. */
  path: string | null;
  /** Where a renamed file was before. */
  previousPath: string | null;
  /** The file that took the place of a deleted one. */
  replacementPath: string | null;
  /** The file was already gone from the disk when it left the library. */
  wasMissing: boolean;
  quality: string | null;
  date: string;
}

export interface FileHistoryResponseContract {
  items: FileHistoryItemContract[];
  hasMore: boolean;
}

export function parseFileHistoryResponseContract(value: unknown): FileHistoryResponseContract {
  const record = expectRecord(value, "file history");
  return {
    items: expectArray(record.items, "fileHistory.items", (item, index) => {
      const label = `fileHistory.items[${index}]`;
      const row = expectRecord(item, label);
      return {
        id: expectNumber(row.id, `${label}.id`),
        event: expectOneOf(row.event, FILE_HISTORY_EVENTS, `${label}.event`),
        title: expectNullableString(row.title, `${label}.title`) ?? null,
        path: expectNullableString(row.path, `${label}.path`) ?? null,
        previousPath: expectNullableString(row.previousPath, `${label}.previousPath`) ?? null,
        replacementPath: expectNullableString(row.replacementPath, `${label}.replacementPath`) ?? null,
        wasMissing: expectBoolean(row.wasMissing, `${label}.wasMissing`),
        quality: expectNullableString(row.quality, `${label}.quality`) ?? null,
        date: expectString(row.date, `${label}.date`),
      };
    }),
    hasMore: expectBoolean(record.hasMore, "fileHistory.hasMore"),
  };
}
