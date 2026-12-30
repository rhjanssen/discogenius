import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pLimit from "p-limit";
import { sqliteWritePressure } from "../../database/sqlite-write-mutex.js";
import { mediaIoLatencyEwmaMs } from "../commands/disk-admission.js";
import { getConfigSection } from "../config/config.js";

/**
 * Library file passes (ALAC to FLAC, FLAC level-8 recompress, ReplayGain) run
 * at low CPU and disk priority, using an AIMD adaptive worker pool driven by
 * runtime media-tier and SQLite-tier telemetry rather than OS disk-type probes.
 */

export const MAX_AUTO_FILE_PASS_WORKERS = 6;
export const ADAPTIVE_POOL_FAST_MS = 200;
export const ADAPTIVE_POOL_SLOW_MS = 1_000;
export const ADAPTIVE_POOL_FAST_STREAK = 3;

/**
 * Upper bound for library file-pass workers: explicit `quality.file_pass_workers`
 * when `>= 1` (clamped to available CPUs), else `Math.max(1, Math.min(6, Math.floor(cpus / 2)))`.
 */
export function maxFilePassWorkers(cpus?: number): number {
  const threads = Math.max(
    1,
    Math.floor(cpus ?? (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length)),
  );
  const configured = getConfigSection("quality").file_pass_workers ?? 0;
  if (configured >= 1) return Math.min(Math.floor(configured), threads);
  return Math.max(1, Math.min(MAX_AUTO_FILE_PASS_WORKERS, Math.floor(threads / 2)));
}

/** Work on a downloaded file is mostly waiting for the disk. On hard disks more than four at a time is no faster. */
const MAX_STAGED_FILES_AT_ONCE = 4;

/** Results in the order of `files`. When one throws, the others finish first, so nothing still works on the files. */
export async function mapStagedFiles<T, R>(files: readonly T[], work: (file: T, index: number) => Promise<R>): Promise<R[]> {
  const limit = pLimit(Math.min(MAX_STAGED_FILES_AT_ONCE, maxFilePassWorkers()));
  const running = files.map((file, index) => limit(() => work(file, index)));
  await Promise.allSettled(running);
  return Promise.all(running);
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

export interface AdaptivePoolOptions {
  /** Upper bound on concurrent workers (`>= 1`). */
  maxConcurrency: number;
  /** Starting concurrency (defaults to `1`, cold-safe on slow HDD/NAS). */
  initialConcurrency?: number;
  /** Media-tier hold latency in ms (defaults to `mediaIoLatencyEwmaMs`). */
  sampleMediaLatencyMs?: () => number;
  /** True when SQLite writer tier is under pressure (defaults to `sqliteWritePressure`). */
  isDbContended?: () => boolean;
  /** True when a foreground import is active or pending handoff. */
  isImportActive?: () => boolean;
  /** Called whenever AIMD adjusts target concurrency. */
  onConcurrencyChange?: (concurrency: number) => void;
}

async function runManagedPool<T>(
  source: AsyncIterable<T> | Iterable<T>,
  config: {
    adaptive: boolean;
    maxConcurrency: number;
    initialConcurrency: number;
    sampleMediaLatencyMs: () => number;
    isDbContended: () => boolean;
    isImportActive: () => boolean;
    onConcurrencyChange?: (concurrency: number) => void;
  },
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const iterator = Symbol.asyncIterator in source
    ? (source as AsyncIterable<T>)[Symbol.asyncIterator]()
    : (source as Iterable<T>)[Symbol.iterator]();

  const maxConcurrency = Math.max(1, Math.floor(config.maxConcurrency));
  let target = Math.min(maxConcurrency, Math.max(1, Math.floor(config.initialConcurrency)));
  let fastStreak = 0;
  let activeLanes = 0;
  let exhausted = false;
  let failure: { error: unknown } | null = null;
  const lanes = new Set<Promise<void>>();

  const onItemCompleted = () => {
    const latencyMs = config.sampleMediaLatencyMs();
    const dbContended = config.isDbContended();
    const importActive = config.isImportActive();

    if (latencyMs > ADAPTIVE_POOL_SLOW_MS || dbContended || importActive) {
      fastStreak = 0;
      const decreased = Math.max(1, Math.floor(target / 2));
      if (decreased !== target) {
        target = decreased;
        config.onConcurrencyChange?.(target);
      }
      return;
    }

    if (latencyMs < ADAPTIVE_POOL_FAST_MS) {
      fastStreak += 1;
      if (fastStreak >= ADAPTIVE_POOL_FAST_STREAK) {
        fastStreak = 0;
        if (target < maxConcurrency) {
          target += 1;
          config.onConcurrencyChange?.(target);
        }
      }
      return;
    }

    fastStreak = 0;
  };

  const spawnLanes = () => {
    while (!failure && !exhausted && activeLanes < target) {
      activeLanes += 1;
      const lanePromise = runLane();
      lanes.add(lanePromise);
      void lanePromise.finally(() => {
        lanes.delete(lanePromise);
      });
    }
  };

  const runLane = async () => {
    try {
      while (!failure && !exhausted) {
        if (activeLanes > target) return;
        const next = await iterator.next();
        if (next.done) {
          exhausted = true;
          return;
        }
        if (failure) return;
        try {
          await worker(next.value);
        } catch (error) {
          failure ??= { error };
          return;
        }
        if (config.adaptive && !failure) {
          onItemCompleted();
          spawnLanes();
        }
      }
    } finally {
      activeLanes -= 1;
    }
  };

  spawnLanes();
  while (lanes.size > 0) {
    await Promise.all([...lanes]);
  }
  if (failure) throw (failure as { error: unknown }).error;
}

/**
 * Pull items from `source` and run up to `concurrency` of them at once. The
 * first error stops new items from starting; running ones finish, then it is
 * rethrown. A worker that wants to skip a failed item catches it itself.
 */
export function runPool<T>(
  source: AsyncIterable<T> | Iterable<T>,
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const cap = Math.max(1, Math.floor(concurrency));
  return runManagedPool(
    source,
    {
      adaptive: false,
      maxConcurrency: cap,
      initialConcurrency: cap,
      sampleMediaLatencyMs: () => 0,
      isDbContended: () => false,
      isImportActive: () => false,
    },
    worker,
  );
}

/**
 * AIMD adaptive worker pool: starts at `1` (cold-safe on HDD/NAS), adds `+1`
 * after 3 consecutive fast completions (`< 200ms`, no SQLite
 * write pressure, no active/pending import), and halves immediately
 * (`max(1, floor(c / 2))`) on slow media (`> 1000ms`), SQLite
 * write pressure, or foreground import activity.
 */
export function runAdaptivePool<T>(
  source: AsyncIterable<T> | Iterable<T>,
  options: AdaptivePoolOptions,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  return runManagedPool(
    source,
    {
      adaptive: true,
      maxConcurrency: options.maxConcurrency,
      initialConcurrency: options.initialConcurrency ?? 1,
      sampleMediaLatencyMs: options.sampleMediaLatencyMs ?? mediaIoLatencyEwmaMs,
      isDbContended: options.isDbContended ?? (() => sqliteWritePressure()),
      isImportActive: options.isImportActive ?? (() => false),
      onConcurrencyChange: options.onConcurrencyChange,
    },
    worker,
  );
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
