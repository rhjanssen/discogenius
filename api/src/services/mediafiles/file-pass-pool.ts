import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfigSection } from "../config/config.js";

/**
 * Library file passes (ALAC to FLAC, FLAC level-8 recompress, ReplayGain) run
 * several jobs at once, at low CPU and disk priority.
 */

/** A rotational disk serves more than a few interleaved readers badly. */
const ROTATIONAL_WORKER_CAP = 4;

export function automaticWorkerCount(threads: number, rotational: boolean): number {
  const half = Math.max(1, Math.floor(threads / 2));
  return rotational ? Math.min(half, ROTATIONAL_WORKER_CAP) : half;
}

/**
 * True unless the block device behind `dir` says it is not rotational. ZFS,
 * mergerfs, NFS and overlay mounts have no such device, so they count as
 * rotational: the safe answer for a library on spinning disks.
 */
export function isRotationalPath(dir: string): boolean {
  try {
    const dev = fs.statSync(dir).dev;
    const major = Math.floor(dev / 256) & 0xfff;
    const minor = (dev & 0xff) | ((Math.floor(dev / 4096) & 0xfff00));
    let device = fs.realpathSync(`/sys/dev/block/${major}:${minor}`);
    for (let depth = 0; depth < 2; depth += 1) {
      const flag = path.join(device, "queue", "rotational");
      if (fs.existsSync(flag)) return fs.readFileSync(flag, "utf8").trim() !== "0";
      device = path.dirname(device);
    }
  } catch {
    // No sysfs entry: treated as rotational.
  }
  return true;
}

/** Setting `quality.file_pass_workers`, or half the threads (at most 4 when a library root is rotational). */
export function filePassWorkerCount(libraryRoots: readonly string[]): number {
  const threads = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const configured = getConfigSection("quality").file_pass_workers ?? 0;
  if (configured >= 1) return Math.min(Math.floor(configured), Math.max(1, threads));
  const rotational = libraryRoots.length === 0 || libraryRoots.some((root) => isRotationalPath(root));
  return automaticWorkerCount(threads, rotational);
}

/**
 * Run a CPU-bound child at low CPU and I/O priority: `nice -n 10` and
 * best-effort class, lowest level. Each job is one single-threaded process.
 */
export function backgroundCommand(binary: string, args: string[]): [string, string[]] {
  if (process.platform !== "linux") return [binary, args];
  return ["ionice", ["-c", "2", "-n", "7", "nice", "-n", "10", binary, ...args]];
}

export type SourceStamp = { size: number; mtimeMs: number };

export function stampOf(file: string): SourceStamp {
  const stat = fs.statSync(file);
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

/** The library file must still be the bytes the job read. */
export function assertUnchanged(file: string, stamp: SourceStamp): void {
  if (!fs.existsSync(file)) throw new Error(`Library file is missing: ${file}`);
  const now = stampOf(file);
  if (now.size !== stamp.size || now.mtimeMs !== stamp.mtimeMs) {
    throw new Error(`${path.basename(file)} changed while it was being processed`);
  }
}

/**
 * Pull items from `source` and run up to `concurrency` of them at once. The
 * first error stops new items from starting; running ones finish, then it is
 * rethrown. A worker that wants to skip a failed item catches it itself.
 */
export async function runPool<T>(
  source: AsyncIterable<T> | Iterable<T>,
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const iterator = Symbol.asyncIterator in source
    ? (source as AsyncIterable<T>)[Symbol.asyncIterator]()
    : (source as Iterable<T>)[Symbol.iterator]();
  let failure: { error: unknown } | null = null;
  const lane = async () => {
    while (!failure) {
      const next = await iterator.next();
      if (next.done || failure) return;
      try {
        await worker(next.value);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.floor(concurrency)) }, lane));
  if (failure) throw (failure as { error: unknown }).error;
}

/** Throughput line for a pass: `files/hour`, items left and an ETA. */
export class PassProgress {
  private readonly startedAt: number;
  done = 0;

  constructor(readonly total: number, private readonly unit: string, private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  percent(): number {
    return this.total > 0 ? Math.min(99, Math.max(1, Math.round((this.done / this.total) * 100))) : 1;
  }

  summary(): string {
    const left = Math.max(0, this.total - this.done);
    const hours = (this.now() - this.startedAt) / 3_600_000;
    const base = `${this.done}/${this.total} ${this.unit}, ${left} left`;
    if (this.done === 0 || hours <= 0) return base;
    const perHour = this.done / hours;
    return `${base}, ${Math.round(perHour)} ${this.unit}/hour, ETA ${formatDuration(left / perHour)}`;
  }
}

function formatDuration(hours: number): string {
  const minutes = Math.round(hours * 60);
  if (minutes < 60) return `${minutes}m`;
  const days = Math.floor(minutes / 1440);
  const rest = minutes % 1440;
  return days > 0 ? `${days}d ${Math.floor(rest / 60)}h` : `${Math.floor(rest / 60)}h ${rest % 60}m`;
}
