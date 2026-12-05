import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseFile } from "music-metadata";
import { getConfigSection } from "../config/config.js";
import { resolveFfmpegBinary, resolveFfprobeBinary } from "./audioUtils.js";
import { backgroundCommand } from "./file-pass-pool.js";
import { readFlacStreamInfo } from "./flac-stream-info.js";

const execFileAsync = promisify(execFile);

export interface AlacStream {
  channels: number;
  bitsPerSample: 16 | 24;
  sampleRate: number;
}

export interface CarriedReplayGain {
  trackGain: number | null;
  trackPeak: number | null;
  albumGain: number | null;
  albumPeak: number | null;
}

export interface EncodedFlac {
  /** Verified FLAC written next to the source under a hidden temporary name. */
  temporaryPath: string;
  md5: string;
  stream: AlacStream;
}

/**
 * The FLAC starts without tags; Discogenius writes them from its own metadata.
 * With "Write media tags" off it may not, so nothing is converted.
 */
export function alacConversionEnabled(): boolean {
  return getConfigSection("quality").convert_alac_to_flac !== false
    && getConfigSection("metadata").write_audio_tags_policy !== "no";
}

export function flacBinary(): string {
  return process.env.FLAC_PATH || "flac";
}

/**
 * The audio stream when the file is stereo (or mono) ALAC this repack may
 * convert. Anything else (AAC, E-AC-3 / Atmos, multichannel, 20/32-bit ALAC)
 * returns null and is left alone.
 */
export async function probeConvertibleAlac(filePath: string): Promise<AlacStream | null> {
  const { stdout } = await execFileAsync(resolveFfprobeBinary(), [
    "-v", "error",
    "-select_streams", "a",
    "-show_entries", "stream=codec_name,channels,sample_rate,bits_per_raw_sample",
    "-of", "json",
    filePath,
  ], { windowsHide: true, maxBuffer: 1024 * 1024 });
  const streams = (JSON.parse(stdout) as { streams?: Array<Record<string, unknown>> }).streams ?? [];
  if (streams.length !== 1) return null;
  const [stream] = streams;
  const channels = Number(stream.channels);
  const bits = Number(stream.bits_per_raw_sample);
  const sampleRate = Number(stream.sample_rate);
  if (stream.codec_name !== "alac") return null;
  if (!(channels === 1 || channels === 2)) return null;
  if (bits !== 16 && bits !== 24) return null;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) return null;
  return { channels, bitsPerSample: bits, sampleRate };
}

/** ReplayGain the source already carries (MP4 freeform atoms), if any. */
export async function readCarriedReplayGain(filePath: string): Promise<CarriedReplayGain | null> {
  const { common } = await parseFile(filePath, { duration: false, skipCovers: true });
  const gain = (value: { dB?: number } | undefined) => (typeof value?.dB === "number" && Number.isFinite(value.dB) ? value.dB : null);
  const peak = (value: { ratio?: number } | undefined) => (typeof value?.ratio === "number" && Number.isFinite(value.ratio) ? value.ratio : null);
  const carried = {
    trackGain: gain(common.replaygain_track_gain),
    trackPeak: peak(common.replaygain_track_peak),
    albumGain: gain(common.replaygain_album_gain),
    albumPeak: peak(common.replaygain_album_peak),
  };
  return carried.trackGain === null ? null : carried;
}

function waitForExit(child: ReturnType<typeof spawn>, label: string, stderr: () => string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (${signal || code}): ${stderr().trim() || "no diagnostic output"}`));
    });
  });
}

/**
 * Decode once with ffmpeg to raw PCM, encode with libFLAC (`flac -8 -V`, which
 * decodes every frame back and compares), and hash the same PCM in-process.
 * The FLAC STREAMINFO MD5 must equal that hash, so the output holds exactly the
 * samples the ALAC decodes to. No tags are copied; the caller writes them.
 */
export async function encodeAlacAsFlac(
  inputPath: string,
  stream: AlacStream,
  options: { isCancelled?: () => boolean; outputPath?: string; lowPriority?: boolean } = {},
): Promise<EncodedFlac> {
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temporaryPath = options.outputPath ?? path.join(path.dirname(inputPath), `.discogenius-transcode-${nonce}.flac`);
  const pcm = stream.bitsPerSample === 24 ? "s24le" : "s16le";
  const ffmpegArgs = [
    "-nostdin", "-hide_banner", "-loglevel", "error",
    ...(options.lowPriority ? ["-threads", "1"] : []),
    "-i", inputPath,
    "-map", "0:a:0", "-map_metadata", "-1",
    "-c:a", `pcm_${pcm}`, "-f", pcm, "-",
  ];
  const flacArgs = [
    "-8", "--verify", "--silent", "--force", "--no-preserve-modtime",
    "--force-raw-format", "--endian=little", "--sign=signed",
    `--channels=${stream.channels}`, `--bps=${stream.bitsPerSample}`, `--sample-rate=${stream.sampleRate}`,
    "-o", temporaryPath, "-",
  ];
  const [decoderCmd, decoderCmdArgs] = options.lowPriority
    ? backgroundCommand(resolveFfmpegBinary(), ffmpegArgs)
    : [resolveFfmpegBinary(), ffmpegArgs];
  const [encoderCmd, encoderCmdArgs] = options.lowPriority
    ? backgroundCommand(flacBinary(), flacArgs)
    : [flacBinary(), flacArgs];
  const decoder = spawn(decoderCmd, decoderCmdArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const encoder = spawn(encoderCmd, encoderCmdArgs, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  let decoderErr = "";
  let encoderErr = "";
  decoder.stderr!.on("data", (chunk) => { decoderErr = `${decoderErr}${String(chunk)}`.slice(-8_192); });
  encoder.stderr!.on("data", (chunk) => { encoderErr = `${encoderErr}${String(chunk)}`.slice(-8_192); });
  const hash = createHash("md5");
  decoder.stdout!.on("data", (chunk: Buffer) => hash.update(chunk));
  decoder.stdout!.pipe(encoder.stdin!);
  encoder.stdin!.on("error", () => { /* surfaced through the encoder exit code */ });
  const cancel = options.isCancelled
    ? setInterval(() => {
      if (options.isCancelled?.()) {
        decoder.kill("SIGTERM");
        encoder.kill("SIGTERM");
      }
    }, 100)
    : null;
  try {
    await Promise.all([
      waitForExit(decoder, "ffmpeg ALAC decode", () => decoderErr),
      waitForExit(encoder, "flac encode", () => encoderErr),
    ]);
    if (options.isCancelled?.()) throw new Error("ALAC to FLAC conversion cancelled");
    const md5 = hash.digest("hex");
    const info = readFlacStreamInfo(temporaryPath);
    if (info.md5 !== md5) {
      throw new Error(`FLAC verification failed for ${path.basename(inputPath)}: STREAMINFO MD5 ${info.md5} != decoded ALAC ${md5}`);
    }
    if (info.bitsPerSample !== stream.bitsPerSample || info.sampleRate !== stream.sampleRate || info.channels !== stream.channels) {
      throw new Error(`FLAC verification failed for ${path.basename(inputPath)}: stream format changed`);
    }
    return { temporaryPath, md5, stream };
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  } finally {
    if (cancel) clearInterval(cancel);
  }
}

/**
 * Repack a staged download (not yet a library row) in place: `<stem>.m4a`
 * becomes `<stem>.flac`. Returns null when the file is not convertible ALAC.
 */
export async function repackStagedAlacAsFlac(
  filePath: string,
  options: { isCancelled?: () => boolean } = {},
): Promise<{ outputPath: string; replayGain: CarriedReplayGain | null } | null> {
  const stream = await probeConvertibleAlac(filePath);
  if (!stream) return null;
  const replayGain = await readCarriedReplayGain(filePath);
  const encoded = await encodeAlacAsFlac(filePath, stream, options);
  const outputPath = `${filePath.slice(0, filePath.length - path.extname(filePath).length)}.flac`;
  if (fs.existsSync(outputPath)) {
    fs.rmSync(encoded.temporaryPath, { force: true });
    throw new Error(`Refusing to overwrite existing FLAC: ${outputPath}`);
  }
  fs.renameSync(encoded.temporaryPath, outputPath);
  fs.rmSync(filePath, { force: true });
  return { outputPath, replayGain };
}
