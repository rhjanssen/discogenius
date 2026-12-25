import { spawn } from "node:child_process";
import { resolveFfmpegBinary } from "./audioUtils.js";

const PARTS = 160;
const SAMPLES_PER_WINDOW = 400;

/** The loudness of a track in equal parts, for the seek bar. Aborting stops the decoder. */
export async function readWaveform(filePath: string, signal: AbortSignal): Promise<number[]> {
  const decoder = spawn(
    resolveFfmpegBinary(),
    ["-nostdin", "-v", "quiet", "-i", filePath, "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"], signal },
  );
  const closed = new Promise<void>((resolve, reject) => { decoder.once("close", () => resolve()); decoder.once("error", reject); });
  closed.catch(() => undefined);

  const windows: number[] = [];
  let sum = 0;
  let count = 0;
  let rest = Buffer.alloc(0);
  for await (const chunk of decoder.stdout) {
    const bytes = Buffer.concat([rest, chunk]);
    const end = bytes.length - (bytes.length % 2);
    for (let offset = 0; offset < end; offset += 2) {
      sum += bytes.readInt16LE(offset) ** 2;
      if (++count < SAMPLES_PER_WINDOW) continue;
      windows.push(Math.sqrt(sum / count));
      sum = count = 0;
    }
    rest = bytes.subarray(end);
  }
  await closed;

  const length = Math.min(PARTS, windows.length);
  const parts = Array.from({ length }, (_, index) => {
    const part = windows.slice(Math.floor(index * windows.length / length), Math.floor((index + 1) * windows.length / length));
    return part.reduce((total, level) => total + level, 0) / part.length;
  });
  const loudest = Math.max(...parts, 1);
  return parts.map((level) => Math.round(level / loudest * 100) / 100);
}
