import { expectArray, expectNumber, expectRecord } from "./runtime.js";

export interface TrackFileWaveformContract {
  /** How loud each equal part of the track is, 1 for the loudest. Empty when the audio cannot be read. */
  levels: number[];
}

export function parseTrackFileWaveformContract(value: unknown): TrackFileWaveformContract {
  const record = expectRecord(value, "waveform");
  return { levels: expectArray(record.levels, "waveform.levels", (level, index) => expectNumber(level, `waveform.levels[${index}]`)) };
}
