import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseFile } from "music-metadata";
import { getConfigSection } from "../config/config.js";
import { repairAlacPackets } from "./audio-damage.js";
import { resolveFfmpegBinary, resolveFfprobeBinary } from "./audioUtils.js";
import { backgroundCommand } from "./file-pass-pool.js";
import { readFlacStreamInfo } from "./flac-stream-info.js";
import { mediaRewritePath, TRANSCODE_TIMEOUT_MS } from "./media-file-rewrite.js";
import { carryMediaTags } from "./media-tag-io.js";

const execFileAsync = promisify(execFile);

export interface LosslessStream {
  codec: string;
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

interface EncodeOptions {
  isCancelled?: () => boolean;
  lowPriority?: boolean;
}

export interface EncodedFlac {
  /** Verified FLAC, tags carried over from the source. */
  temporaryPath: string;
  md5: string;
  stream: LosslessStream;
}

/** Integer PCM sources "Always store lossless audio as FLAC" repacks. FLAC is a source only for recompress. */
const LOSSLESS_SOURCE_CODECS = new Set(["alac", "pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be", "wavpack", "ape"]);

export function losslessStorageEnabled(): boolean {
  return getConfigSection("quality").lossless_storage === "flac";
}

export function flacBinary(): string {
  return process.env.FLAC_PATH || "flac";
}

const FFPROBE_TIMEOUT_MS = 30_000;
const FFPROBE_RETRY_DELAY_MS = 500;
const FFPROBE_MAX_ATTEMPTS = 2;

const TRANSIENT_FS_ERROR_CODES = new Set(["ETIMEDOUT", "EAGAIN", "EBUSY", "EMFILE", "ENFILE", "EIO"]);
const PERMANENT_FS_ERROR_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR"]);

type FfprobeRunner = (filePath: string) => Promise<{ stdout: string; stderr?: string }>;

export function isTransientFfprobeError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as {
    code?: unknown;
    signal?: unknown;
    killed?: unknown;
    stderr?: unknown;
  };
  const code = typeof err.code === "string" ? err.code : null;
  if (code && PERMANENT_FS_ERROR_CODES.has(code)) return false;
  if (err.killed === true || err.signal === "SIGTERM" || err.signal === "SIGKILL") return true;
  if (code && TRANSIENT_FS_ERROR_CODES.has(code)) return true;
  // A non-zero exit with empty stderr typically means the process was killed
  // or starved under load rather than reporting a corrupt/unreadable input.
  const stderr = typeof err.stderr === "string" ? err.stderr.trim() : "";
  return stderr.length === 0;
}

function defaultRunFfprobe(filePath: string): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(resolveFfprobeBinary(), [
    "-v", "error",
    "-select_streams", "a",
    "-show_entries", "stream=codec_name,channels,sample_rate,bits_per_sample,bits_per_raw_sample",
    "-of", "json",
    filePath,
  ], { windowsHide: true, maxBuffer: 1024 * 1024, timeout: FFPROBE_TIMEOUT_MS });
}

function formatFfprobeFailure(filePath: string, error: unknown, attempts: number): Error {
  const baseName = path.basename(filePath);
  const attemptLabel = attempts === 1 ? "1 attempt" : `${attempts} attempts`;
  if (error instanceof SyntaxError) {
    return new Error(`ffprobe returned empty or truncated JSON for ${baseName} after ${attemptLabel}`, { cause: error });
  }
  const err = error as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown; message?: unknown };
  const detail = (typeof err?.stderr === "string" && err.stderr.trim())
    || (typeof err?.message === "string" && err.message.trim())
    || String(error);
  if (err?.killed === true || err?.signal === "SIGTERM" || err?.signal === "SIGKILL" || err?.code === "ETIMEDOUT") {
    return new Error(`ffprobe timed out probing ${baseName} after ${attemptLabel}: ${detail}`, { cause: error });
  }
  return new Error(`ffprobe failed transiently on ${baseName} after ${attemptLabel}: ${detail}`, { cause: error });
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The audio stream when the file is mono or stereo 16/24-bit integer lossless
 * audio this repack may convert. Lossy codecs, E-AC-3 / TrueHD (Atmos), more
 * than two channels, float or 32-bit PCM return null and are left alone.
 */
export async function probeLosslessSource(
  filePath: string,
  options: { includeFlac?: boolean; runFfprobe?: FfprobeRunner; retryDelayMs?: number } = {},
): Promise<LosslessStream | null> {
  const runFfprobe = options.runFfprobe ?? defaultRunFfprobe;
  const retryDelayMs = options.retryDelayMs ?? FFPROBE_RETRY_DELAY_MS;
  let parsed: { streams?: Array<Record<string, unknown>> } | null = null;
  for (let attempt = 1; attempt <= FFPROBE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const { stdout } = await runFfprobe(filePath);
      if (!stdout.trim()) {
        throw new SyntaxError("Unexpected end of JSON input");
      }
      parsed = JSON.parse(stdout) as { streams?: Array<Record<string, unknown>> };
      break;
    } catch (error) {
      if (!isTransientFfprobeError(error)) {
        throw error;
      }
      if (attempt >= FFPROBE_MAX_ATTEMPTS) {
        throw formatFfprobeFailure(filePath, error, attempt);
      }
      await delay(retryDelayMs);
    }
  }
  const streams = parsed?.streams ?? [];
  if (streams.length !== 1) return null;
  const [stream] = streams;
  const codec = String(stream.codec_name ?? "");
  const channels = Number(stream.channels);
  const bits = Number(stream.bits_per_raw_sample) || Number(stream.bits_per_sample);
  const sampleRate = Number(stream.sample_rate);
  if (!LOSSLESS_SOURCE_CODECS.has(codec) && !(options.includeFlac && codec === "flac")) return null;
  if (!(channels === 1 || channels === 2)) return null;
  if (bits !== 16 && bits !== 24) return null;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) return null;
  return { codec, channels, bitsPerSample: bits, sampleRate };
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
 * samples the source decodes to. Then tags, lyrics and pictures are copied
 * from the source; the caller's retag rewrites Discogenius' own tags. An ALAC
 * source that does not decode is repaired in a copy first.
 */
export async function encodeLosslessAsFlac(
  inputPath: string,
  stream: LosslessStream,
  options: EncodeOptions = {},
): Promise<EncodedFlac> {
  try {
    return await encodeDecodableAsFlac(inputPath, stream, options);
  } catch (error) {
    if (stream.codec !== "alac" || options.isCancelled?.()) throw error;
    const repairedPath = mediaRewritePath(inputPath);
    try {
      if (!await repairAlacPackets(inputPath, repairedPath)) throw error;
      return await encodeDecodableAsFlac(repairedPath, stream, options);
    } finally {
      fs.rmSync(repairedPath, { force: true });
    }
  }
}

async function encodeDecodableAsFlac(
  inputPath: string,
  stream: LosslessStream,
  options: EncodeOptions,
): Promise<EncodedFlac> {
  const temporaryPath = `${mediaRewritePath(inputPath).slice(0, -path.extname(inputPath).length)}.flac`;
  const pcm = stream.bitsPerSample === 24 ? "s24le" : "s16le";
  const ffmpegArgs = [
    // Without -xerror ffmpeg leaves out packets it cannot decode and still reports success.
    "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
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
  // Both only write a temporary file, so there is nothing to shut down cleanly.
  const stop = () => {
    decoder.kill("SIGKILL");
    encoder.kill("SIGKILL");
  };
  const cancel = setInterval(() => { if (options.isCancelled?.()) stop(); }, 100);
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; stop(); }, TRANSCODE_TIMEOUT_MS);
  const exits = [
    waitForExit(decoder, `ffmpeg ${stream.codec} decode`, () => decoderErr),
    waitForExit(encoder, "flac encode", () => encoderErr),
  ];
  try {
    await Promise.all(exits).catch(async (error) => {
      // One side failed: the other would wait on the pipe forever.
      stop();
      await Promise.allSettled(exits);
      if (!options.isCancelled?.()) {
        throw timedOut ? new Error(`FLAC encode of ${path.basename(inputPath)} timed out`) : error;
      }
    });
    if (options.isCancelled?.()) throw new Error("FLAC encode cancelled");
    const md5 = hash.digest("hex");
    const info = readFlacStreamInfo(temporaryPath);
    if (info.md5 !== md5) {
      throw new Error(`FLAC verification failed for ${path.basename(inputPath)}: STREAMINFO MD5 ${info.md5} != decoded source ${md5}`);
    }
    if (info.bitsPerSample !== stream.bitsPerSample || info.sampleRate !== stream.sampleRate || info.channels !== stream.channels) {
      throw new Error(`FLAC verification failed for ${path.basename(inputPath)}: stream format changed`);
    }
    await carryMediaTags(inputPath, temporaryPath);
    if (readFlacStreamInfo(temporaryPath).md5 !== md5) {
      throw new Error(`FLAC verification failed for ${path.basename(inputPath)}: tag copy changed the audio`);
    }
    return { temporaryPath, md5, stream };
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  } finally {
    clearInterval(cancel);
    clearTimeout(timeout);
  }
}

/**
 * Repack a staged import (not yet a library row) in place: `<stem>.m4a`,
 * `.wav`, `.aiff`, `.wv` or `.ape` becomes `<stem>.flac`. Returns null when the
 * file is not convertible lossless audio.
 */
export async function repackStagedLosslessAsFlac(
  filePath: string,
  options: { isCancelled?: () => boolean } = {},
): Promise<{ outputPath: string; replayGain: CarriedReplayGain | null } | null> {
  const stream = await probeLosslessSource(filePath);
  if (!stream) return null;
  const replayGain = await readCarriedReplayGain(filePath);
  const encoded = await encodeLosslessAsFlac(filePath, stream, options);
  const outputPath = `${filePath.slice(0, filePath.length - path.extname(filePath).length)}.flac`;
  if (fs.existsSync(outputPath)) {
    fs.rmSync(encoded.temporaryPath, { force: true });
    throw new Error(`Refusing to overwrite existing FLAC: ${outputPath}`);
  }
  fs.renameSync(encoded.temporaryPath, outputPath);
  fs.rmSync(filePath, { force: true });
  return { outputPath, replayGain };
}
