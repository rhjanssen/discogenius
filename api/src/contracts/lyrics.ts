import { expectArray, expectBoolean, expectNumber, expectRecord, expectString } from "./runtime.js";

export interface LyricLineContract {
  /** Seconds into the track; null in lyrics without times. */
  time: number | null;
  text: string;
}

export interface TrackFileLyricsContract {
  synchronized: boolean;
  lines: LyricLineContract[];
}

export function parseTrackFileLyricsContract(value: unknown): TrackFileLyricsContract {
  const record = expectRecord(value, "lyrics");
  return {
    synchronized: expectBoolean(record.synchronized, "lyrics.synchronized"),
    lines: expectArray(record.lines, "lyrics.lines", (item, index) => {
      const line = expectRecord(item, `lyrics.lines[${index}]`);
      return {
        time: line.time === null ? null : expectNumber(line.time, `lyrics.lines[${index}].time`),
        text: expectString(line.text, `lyrics.lines[${index}].text`),
      };
    }),
  };
}
