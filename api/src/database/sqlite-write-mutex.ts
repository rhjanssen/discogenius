/**
 * Process-wide SQLite writer mutex.
 *
 * Lidarr runs three command threads against one SQLite file with
 * `BusyTimeout = 1000` and no per-route retry loops. That works because those
 * threads *block* on the lock and ASP.NET still serves other requests from the
 * thread pool. Discogenius cannot copy the blocking part on the HTTP event loop,
 * so Discogenius adds asynchronous admission for its shared SQLite writer.
 * This mutex is a Node adaptation, not an implementation copied from Lidarr.
 *
 * Command / download / WAL workers take the mutex synchronously (`Atomics.wait`).
 * Async HTTP/scheduler writes take it with `Atomics.waitAsync` so the event loop
 * stays free. Re-entrant: a transaction that already holds the mutex does not
 * wait on itself.
 */
import { isMainThread, workerData } from "node:worker_threads";
import { AsyncLocalStorage } from "node:async_hooks";

export const SQLITE_WRITE_MUTEX_WORKER_DATA_KEY = "sqliteWriteMutex";
export const SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY = "sqliteWriteMutexOwner";

const MUTEX_GLOBAL_KEY = "__discogeniusSqliteWriteMutexSab";

const OWNER_INDEX = 0;
const TOKEN_ALLOCATOR_INDEX = 1;
const ACQUIRED_AT_SECONDS_INDEX = 2;
const WAITING_WRITERS_INDEX = 3;
const GRANTS_INDEX = 4;
const TOTAL_WAIT_MS_INDEX = 5;
const MAX_WAIT_MS_INDEX = 6;
const MAX_QUEUE_DEPTH_INDEX = 7;
const MAX_HOLD_MS_INDEX = 8;
const TICKET_INDEX = 9;
const HELD_SLOT_INDEX = 10;
const ACQUIRED_AT_MILLISECOND_INDEX = 11;
const LAST_RELEASED_AT_SECONDS_INDEX = 12;
const LAST_RELEASED_AT_MILLISECOND_INDEX = 13;
const LAST_HOLD_MS_INDEX = 14;
const TOTAL_HOLD_MS_INDEX = 15;
const CURRENT_WAIT_MS_INDEX = 16;
const LABEL_CELLS = 48;
const LONGEST_LABEL_INDEX = 17;
const QUEUE_START = LONGEST_LABEL_INDEX + LABEL_CELLS;
const QUEUE_CAPACITY = 256;
const SLOT_CELLS = 3 + LABEL_CELLS;
const SLOT_LABEL_OFFSET = 3;
const LABEL_STATS_START = QUEUE_START + QUEUE_CAPACITY * SLOT_CELLS;
const LABEL_STATS_CAPACITY = 512;
const LABEL_STAT_LABEL_CELLS = 24;
// Upper bounds in ms for per-label hold duration histogram (p95 reporting).
const HOLD_HISTOGRAM_BOUNDS_MS = [1, 2, 5, 10, 20, 40, 80, 125, 250, 500, 1000, 2000, 5000, 15000, 60000, 0x7fffffff] as const;
const LABEL_STAT_HISTOGRAM_CELLS = HOLD_HISTOGRAM_BOUNDS_MS.length;
const LABEL_STAT_HISTOGRAM_OFFSET = 6 + LABEL_STAT_LABEL_CELLS;
const LABEL_STAT_CELLS = LABEL_STAT_HISTOGRAM_OFFSET + LABEL_STAT_HISTOGRAM_CELLS;
const MUTEX_BYTE_LENGTH = (LABEL_STATS_START + LABEL_STATS_CAPACITY * LABEL_STAT_CELLS) * Int32Array.BYTES_PER_ELEMENT;

export const DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS = 250;
const HOLD_BUDGET_WARN_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_BUDGET_WARN_LABELS = 256;

export interface SqliteWriteHoldBudgetOverride {
  maxHoldMs: number;
  reason: string;
}

/**
 * Thrown in test runtimes after a SQLite write-gate section exceeds its hold
 * budget. The throw happens strictly *after* the gated work has already
 * committed and the mutex has been released — it is a post-commit diagnostic
 * guard, never a transaction rollback.
 */
export class SqliteWriteHoldBudgetError extends Error {
  readonly label: string;
  readonly heldMs: number;
  readonly budgetMs: number;

  constructor(label: string, heldMs: number, budgetMs: number) {
    super(`[SQLITE-WRITE] hold budget exceeded: ${label} held ${heldMs}ms (budget ${budgetMs}ms)`);
    this.name = "SqliteWriteHoldBudgetError";
    this.label = label;
    this.heldMs = heldMs;
    this.budgetMs = budgetMs;
  }
}

const holdBudgetOverrides = new Map<string, SqliteWriteHoldBudgetOverride>();
const lastBudgetWarnAtByLabel = new Map<string, number>();
let holdBudgetTestModeOverride: boolean | null = null;

function isTestRuntime(): boolean {
  if (holdBudgetTestModeOverride !== null) return holdBudgetTestModeOverride;
  return process.env.NODE_ENV === "test"
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes("--test");
}

/** Register an explicit per-label hold budget override with a required reason. */
export function registerSqliteWriteHoldBudget(
  label: string,
  override: SqliteWriteHoldBudgetOverride,
): void {
  const key = statsLabel(label);
  if (!Number.isFinite(override.maxHoldMs) || override.maxHoldMs <= 0) {
    throw new Error(`Invalid hold budget for ${key}: maxHoldMs must be a positive number`);
  }
  if (typeof override.reason !== "string" || override.reason.trim().length === 0) {
    throw new Error(`Hold budget override for ${key} requires a non-empty reason`);
  }
  holdBudgetOverrides.set(key, { maxHoldMs: override.maxHoldMs, reason: override.reason.trim() });
}

export function clearSqliteWriteHoldBudgetOverride(label: string): void {
  holdBudgetOverrides.delete(statsLabel(label));
}

/**
 * Test runtimes default to 2x the budget: slow or loaded CI runners stretch
 * test-setup writes to ~250-300 ms and made CI flaky (#274). Holds that are
 * genuinely long still fail. Set the env var to 1 to assert the exact default.
 */
export const DEFAULT_TEST_HOLD_BUDGET_MULTIPLIER = 2;

function testHoldBudgetMultiplier(): number {
  if (!isTestRuntime()) return 1;
  const raw = process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER;
  if (!raw) return DEFAULT_TEST_HOLD_BUDGET_MULTIPLIER;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export function sqliteWriteHoldBudgetMs(label: string): number {
  const base = holdBudgetOverrides.get(statsLabel(label))?.maxHoldMs ?? DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS;
  return Math.round(base * testHoldBudgetMultiplier());
}

export function setSqliteWriteHoldBudgetTestModeForTests(enabled: boolean | null): void {
  holdBudgetTestModeOverride = enabled;
}

export function resetSqliteWriteHoldBudgetWarningsForTests(): void {
  lastBudgetWarnAtByLabel.clear();
}

export function listSqliteWriteHoldBudgetOverrides(): Record<string, SqliteWriteHoldBudgetOverride> {
  return Object.fromEntries(holdBudgetOverrides.entries());
}

/**
 * Evaluate the hold budget *after* the write mutex has been released and any
 * SQLite transaction has already committed. In tests, returns an error to
 * throw to the caller; in production, logs a rate-limited warning.
 */
function checkHoldBudget(label: string, heldMs: number, exited: boolean): SqliteWriteHoldBudgetError | null {
  if (exited) return null;
  const budgetMs = sqliteWriteHoldBudgetMs(label);
  if (heldMs <= budgetMs) return null;
  if (isTestRuntime()) {
    return new SqliteWriteHoldBudgetError(label, heldMs, budgetMs);
  }
  const now = Date.now();
  let warnKey = statsLabel(label);
  if (!lastBudgetWarnAtByLabel.has(warnKey) && lastBudgetWarnAtByLabel.size >= MAX_BUDGET_WARN_LABELS) {
    for (const [entryKey, warnedAt] of lastBudgetWarnAtByLabel) {
      if (now - warnedAt >= HOLD_BUDGET_WARN_COOLDOWN_MS) {
        lastBudgetWarnAtByLabel.delete(entryKey);
      }
    }
    if (lastBudgetWarnAtByLabel.size >= MAX_BUDGET_WARN_LABELS) {
      warnKey = "<other>";
    }
  }
  const lastWarnAt = lastBudgetWarnAtByLabel.get(warnKey) ?? -Infinity;
  if (now - lastWarnAt >= HOLD_BUDGET_WARN_COOLDOWN_MS) {
    lastBudgetWarnAtByLabel.set(warnKey, now);
    console.warn(`[SQLITE-WRITE] hold budget exceeded: ${warnKey} held ${heldMs}ms (budget ${budgetMs}ms)`);
  }
  return null;
}

export interface SqliteWriteLabelStats {
  label: string;
  grants: number;
  totalHoldMs: number;
  maxHoldMs: number;
  p95HoldMs: number;
  averageHoldMs: number;
  totalWaitMs: number;
  maxWaitMs: number;
  averageWaitMs: number;
}

type MutexTls = { holds: number; context: symbol | null };

const tls: MutexTls = { holds: 0, context: null };
const writeContext = new AsyncLocalStorage<symbol>();

function readWorkerDataMutex(): SharedArrayBuffer | null {
  const data = workerData as Record<string, unknown> | null;
  const value = data?.[SQLITE_WRITE_MUTEX_WORKER_DATA_KEY];
  return value instanceof SharedArrayBuffer ? value : null;
}

export function getOrCreateSqliteWriteMutexSab(): SharedArrayBuffer {
  const globalState = globalThis as Record<string, unknown>;
  const existing = globalState[MUTEX_GLOBAL_KEY];
  if (existing instanceof SharedArrayBuffer && existing.byteLength >= MUTEX_BYTE_LENGTH) {
    return existing;
  }

  const fromWorker = readWorkerDataMutex();
  if (fromWorker && fromWorker.byteLength >= MUTEX_BYTE_LENGTH) {
    globalState[MUTEX_GLOBAL_KEY] = fromWorker;
    return fromWorker;
  }

  if (!isMainThread && fromWorker) {
    throw new Error(`Inherited SQLite writer mutex is ${fromWorker.byteLength} bytes; expected at least ${MUTEX_BYTE_LENGTH}`);
  }

  // The first two cells are the current owner and token allocator. The rest
  // are shared contention counters so health reports the mutex workers really
  // use instead of the retired postMessage owner queue.
  // The owner token lets a parent release a dead worker's lock. A one-bit
  // mutex stayed locked forever when the watchdog terminated a worker in the
  // middle of a SQLite write.
  const created = new SharedArrayBuffer(MUTEX_BYTE_LENGTH);
  globalState[MUTEX_GLOBAL_KEY] = created;
  return created;
}

function mutexView(): Int32Array {
  return new Int32Array(getOrCreateSqliteWriteMutexSab());
}

export function allocateSqliteWriteMutexOwnerToken(): number {
  const view = mutexView();
  let token = Atomics.add(view, TOKEN_ALLOCATOR_INDEX, 1) + 1;
  if (token <= 0) {
    Atomics.store(view, TOKEN_ALLOCATOR_INDEX, 1);
    token = 1;
  }
  return token;
}

let localOwnerToken = 0;

function currentOwnerToken(): number {
  if (localOwnerToken > 0) return localOwnerToken;
  const data = workerData as Record<string, unknown> | null;
  const inherited = Number(data?.[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]);
  localOwnerToken = Number.isInteger(inherited) && inherited > 0
    ? inherited
    : allocateSqliteWriteMutexOwnerToken();
  return localOwnerToken;
}

export function sqliteWriteMutexWorkerData(): Record<string, SharedArrayBuffer | number> {
  return {
    [SQLITE_WRITE_MUTEX_WORKER_DATA_KEY]: getOrCreateSqliteWriteMutexSab(),
    [SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]: allocateSqliteWriteMutexOwnerToken(),
  };
}

export function holdsSqliteWriteMutex(): boolean {
  return tls.holds > 0 && (tls.context === null || writeContext.getStore() === tls.context);
}

/** True when any thread in this process currently holds the writer mutex. */
export function isSqliteWriteMutexHeld(): boolean {
  return Atomics.load(mutexView(), OWNER_INDEX) !== 0;
}

/** True while the thread holding `ownerToken` is queued for the mutex and not yet granted. */
export function isSqliteWriteMutexWaiter(ownerToken: number): boolean {
  if (!Number.isInteger(ownerToken) || ownerToken <= 0) return false;
  const view = mutexView();
  const heldSlot = Atomics.load(view, OWNER_INDEX) === ownerToken ? Atomics.load(view, HELD_SLOT_INDEX) : 0;
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    const slot = QUEUE_START + index * SLOT_CELLS;
    if (slot !== heldSlot && Atomics.load(view, slot) === ownerToken) return true;
  }
  return false;
}

export const DEFAULT_WRITE_GATE_SHIELD_CAP_MS = 120_000;
export const SQLITE_WRITE_PRESSURE_WAIT_MS = 100;
export const SQLITE_WRITE_PRESSURE_HOLD_MS = DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS;
export const SQLITE_WRITE_PRESSURE_GRACE_MS = 15_000;

/**
 * True when the SQLite writer tier is experiencing contention or slow commits:
 * - at least one writer is queued (`WAITING_WRITERS_INDEX > 0`),
 * - the current holder waited >= 100ms to acquire (`CURRENT_WAIT_MS_INDEX >= 100`),
 * - an active hold has already exceeded 250ms (below the hung-worker shield cap),
 * - or the most recent release held >= 250ms within the grace window (including
 *   `isSqliteWriteGateContended()`'s post-release grace after >= 1s holds).
 *
 * A brief, uncontended write (< 250ms with 0 waiters, e.g. `commands:claim`)
 * does not report pressure so SSD-backed DBs run concurrent work without false
 * throttling.
 */
export function sqliteWritePressure(
  now: number = Date.now(),
  gracePeriodMs = SQLITE_WRITE_PRESSURE_GRACE_MS,
): boolean {
  const view = mutexView();
  if (Atomics.load(view, WAITING_WRITERS_INDEX) > 0) return true;
  if (Atomics.load(view, CURRENT_WAIT_MS_INDEX) >= SQLITE_WRITE_PRESSURE_WAIT_MS) return true;

  const rawOwner = Atomics.load(view, OWNER_INDEX);
  if (rawOwner !== 0) {
    const acquiredSeconds = Atomics.load(view, ACQUIRED_AT_SECONDS_INDEX);
    const acquiredMs = Atomics.load(view, ACQUIRED_AT_MILLISECOND_INDEX);
    if (acquiredSeconds > 0) {
      const heldMs = Math.max(0, now - (acquiredSeconds * 1000 + acquiredMs));
      if (heldMs >= SQLITE_WRITE_PRESSURE_HOLD_MS && heldMs < DEFAULT_WRITE_GATE_SHIELD_CAP_MS) {
        return true;
      }
    }
  } else if (isSqliteWriteGateContended(now, gracePeriodMs)) {
    return true;
  }

  const lastHoldMs = Atomics.load(view, LAST_HOLD_MS_INDEX);
  const lastReleasedSeconds = Atomics.load(view, LAST_RELEASED_AT_SECONDS_INDEX);
  if (lastHoldMs >= SQLITE_WRITE_PRESSURE_HOLD_MS && lastReleasedSeconds > 0) {
    const releasedAt = lastReleasedSeconds * 1000 + Atomics.load(view, LAST_RELEASED_AT_MILLISECOND_INDEX);
    const grace = Math.min(Math.max(lastHoldMs, gracePeriodMs), 60_000);
    if (now >= releasedAt && now - releasedAt < grace) {
      return true;
    }
  }

  return false;
}

/**
 * True when the SQLite write gate is actively held (and younger than maxHoldCapMs),
 * or was released within gracePeriodMs after a non-trivial hold. A job whose heartbeat
 * expired while blocked on the write gate needs time to acquire and renew after the holder exits.
 * If a hold exceeds maxHoldCapMs, it is treated as a hung worker and no longer shields recovery.
 */
export function isSqliteWriteGateContended(
  now: number = Date.now(),
  gracePeriodMs = 15_000,
  maxHoldCapMs = DEFAULT_WRITE_GATE_SHIELD_CAP_MS,
): boolean {
  const view = mutexView();
  const rawOwner = Atomics.load(view, OWNER_INDEX);
  if (rawOwner !== 0) {
    const acquiredSeconds = Atomics.load(view, ACQUIRED_AT_SECONDS_INDEX);
    const acquiredMs = Atomics.load(view, ACQUIRED_AT_MILLISECOND_INDEX);
    if (acquiredSeconds > 0) {
      const heldMs = Math.max(0, now - (acquiredSeconds * 1000 + acquiredMs));
      if (heldMs >= maxHoldCapMs) {
        return false;
      }
    }
    return true;
  }

  const lastReleasedSeconds = Atomics.load(view, LAST_RELEASED_AT_SECONDS_INDEX);
  const lastReleasedMs = Atomics.load(view, LAST_RELEASED_AT_MILLISECOND_INDEX);
  const lastHoldMs = Atomics.load(view, LAST_HOLD_MS_INDEX);
  if (lastHoldMs >= 1_000 && lastReleasedSeconds > 0) {
    const releasedAt = lastReleasedSeconds * 1000 + lastReleasedMs;
    const grace = Math.min(Math.max(lastHoldMs, gracePeriodMs), 60_000);
    if (now >= releasedAt && now - releasedAt < grace) {
      return true;
    }
  }

  return false;
}

export function resetSqliteWriteGateContentionForTests(): void {
  const view = mutexView();
  Atomics.store(view, LAST_RELEASED_AT_SECONDS_INDEX, 0);
  Atomics.store(view, LAST_RELEASED_AT_MILLISECOND_INDEX, 0);
  Atomics.store(view, LAST_HOLD_MS_INDEX, 0);
}

/** Reset cumulative write-lock hold/wait counters and per-label breakdown for benchmarks/tests. */
export function resetSqliteWriteMutexStatsForTests(): void {
  const view = mutexView();
  Atomics.store(view, GRANTS_INDEX, 0);
  Atomics.store(view, TOTAL_WAIT_MS_INDEX, 0);
  Atomics.store(view, MAX_WAIT_MS_INDEX, 0);
  Atomics.store(view, MAX_QUEUE_DEPTH_INDEX, 0);
  Atomics.store(view, MAX_HOLD_MS_INDEX, 0);
  Atomics.store(view, TOTAL_HOLD_MS_INDEX, 0);
  Atomics.store(view, CURRENT_WAIT_MS_INDEX, 0);
  writeLabel(view, LONGEST_LABEL_INDEX, "");
  for (let i = 0; i < LABEL_STATS_CAPACITY; i++) {
    const base = LABEL_STATS_START + i * LABEL_STAT_CELLS;
    Atomics.store(view, base, 0);
    Atomics.store(view, base + 1, 0);
    Atomics.store(view, base + 2, 0);
    Atomics.store(view, base + 3, 0);
    Atomics.store(view, base + 4, 0);
    Atomics.store(view, base + 5, 0);
    for (let b = 0; b < LABEL_STAT_HISTOGRAM_CELLS; b++) {
      Atomics.store(view, base + LABEL_STAT_HISTOGRAM_OFFSET + b, 0);
    }
  }
}

function atomicMax(view: Int32Array, index: number, value: number): void {
  let current = Atomics.load(view, index);
  while (value > current) {
    const observed = Atomics.compareExchange(view, index, current, value);
    if (observed === current) return;
    current = observed;
  }
}

function writeLabel(view: Int32Array, offset: number, label: string, cells = LABEL_CELLS): void {
  const bytes = new Uint8Array(view.buffer, offset * 4, cells * 4);
  bytes.fill(0);
  new TextEncoder().encodeInto(label, bytes.subarray(0, bytes.length - 1));
}

function readLabel(view: Int32Array, offset: number, cells = LABEL_CELLS): string | null {
  const bytes = new Uint8Array(view.buffer, offset * 4, cells * 4);
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(bytes.subarray(0, end < 0 ? bytes.length : end)) || null;
}

function saturatedAdd(view: Int32Array, index: number, delta: number): void {
  if (delta <= 0) return;
  const current = Atomics.load(view, index);
  const next = Math.min(0x7fffffff, current + delta);
  Atomics.store(view, index, next);
}

const SQL_LABEL = /^\s*(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|WITH|CREATE|DROP|ALTER|PRAGMA|SELECT)\s+([\w."]+)?/i;
const DYNAMIC_ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|(?:MPREb_|OLAK5uy_|UC)[A-Za-z0-9_-]+|.*[-_]\d+)$/i;
const BOUNDED_TWO_SEGMENT_PREFIXES = new Set(["rematch-stored-release"]);

/** Fold dynamic SQL/entity suffixes so per-label SAB slots and warning maps stay bounded. */
function foldDynamicLabel(raw: string): string {
  if (!raw.includes(":")) return raw;
  const segments = raw.split(":");
  if (segments.length >= 3 && BOUNDED_TWO_SEGMENT_PREFIXES.has(segments[0])) {
    return `${segments[0]}:${segments[1]}`;
  }
  let changed = false;
  const folded = segments.map((segment, index) => {
    if (index === 0 || !DYNAMIC_ID_SEGMENT.test(segment)) return segment;
    changed = true;
    return "*";
  });
  if (!changed) return raw;
  while (folded.length > 2 && folded[folded.length - 1] === "*") {
    folded.pop();
  }
  return folded.join(":");
}

/** Ungated `stmt.run()` passes its SQL as the label; fold it to verb + table so the set stays bounded. */
function statsLabel(label: string | null): string {
  if (!label) return "unlabelled";
  const sql = SQL_LABEL.exec(label);
  const verb = sql?.[1].toUpperCase().replace(/\s+/g, " ");
  const name = sql
    ? `sql:${verb}${sql[2] && verb !== "WITH" ? ` ${sql[2].replace(/"/g, "")}` : ""}`
    : foldDynamicLabel(label);
  // Keep only whole characters that fit the slot, so the stored label reads back equal to this key.
  const bytes = new Uint8Array(LABEL_STAT_LABEL_CELLS * 4 - 1);
  return new TextDecoder().decode(bytes.subarray(0, new TextEncoder().encodeInto(name, bytes).written));
}

/** Per-thread label -> slot cache. Slots never move until a test reset, which the label check catches. */
const labelSlotCache = new Map<string, number>();

/** Runs inside the release critical section (OWNER_INDEX is -ownerToken), so slot allocation cannot race. */
function recordLabelHoldStats(view: Int32Array, label: string, heldMs: number, waitedMs: number): void {
  let base = labelSlotCache.get(label);
  if (base === undefined || Atomics.load(view, base) === 0 || readLabel(view, base + 6, LABEL_STAT_LABEL_CELLS) !== label) {
    base = undefined;
    const overflow = LABEL_STATS_START + (LABEL_STATS_CAPACITY - 1) * LABEL_STAT_CELLS;
    for (let candidate = LABEL_STATS_START; candidate < overflow; candidate += LABEL_STAT_CELLS) {
      if (Atomics.load(view, candidate) === 0) {
        writeLabel(view, candidate + 6, label, LABEL_STAT_LABEL_CELLS);
        Atomics.store(view, candidate, 1);
        base = candidate;
        break;
      }
      if (readLabel(view, candidate + 6, LABEL_STAT_LABEL_CELLS) === label) {
        base = candidate;
        break;
      }
    }
    if (base === undefined) {
      base = overflow;
      if (Atomics.load(view, base) === 0) {
        writeLabel(view, base + 6, "<other>", LABEL_STAT_LABEL_CELLS);
        Atomics.store(view, base, 1);
      }
    } else {
      labelSlotCache.set(label, base);
    }
  }
  saturatedAdd(view, base + 1, 1);
  saturatedAdd(view, base + 2, heldMs);
  atomicMax(view, base + 3, heldMs);
  saturatedAdd(view, base + 4, waitedMs);
  atomicMax(view, base + 5, waitedMs);
  let bucket = LABEL_STAT_HISTOGRAM_CELLS - 1;
  for (let b = 0; b < LABEL_STAT_HISTOGRAM_CELLS; b++) {
    if (heldMs <= HOLD_HISTOGRAM_BOUNDS_MS[b]) {
      bucket = b;
      break;
    }
  }
  saturatedAdd(view, base + LABEL_STAT_HISTOGRAM_OFFSET + bucket, 1);
}

function estimateHistogramP95Ms(view: Int32Array, base: number, grants: number, maxHoldMs: number): number {
  if (grants <= 0 || maxHoldMs <= 0) return 0;
  const target = Math.ceil(grants * 0.95);
  let cumulative = 0;
  for (let b = 0; b < LABEL_STAT_HISTOGRAM_CELLS; b++) {
    cumulative += Math.max(0, Atomics.load(view, base + LABEL_STAT_HISTOGRAM_OFFSET + b));
    if (cumulative >= target) {
      return Math.min(maxHoldMs, HOLD_HISTOGRAM_BOUNDS_MS[b]);
    }
  }
  return maxHoldMs;
}

function busyError(): Error & { code: string } {
  return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
}

type WriteRequest = { slot: number; waitingSince: number };

/**
 * Lease and heartbeat renewals go ahead of ordinary writers. They are one
 * short UPDATE each, and a renewal that queues behind a convoy lets the
 * watchdog requeue a healthy job.
 */
const PRIORITY_WRITE_LABELS = new Set(["command:heartbeat", "download:heartbeat"]);

/**
 * A free mutex that the first waiter in line (priority or not) has not
 * claimed within this window is open to any waiter. The head of the queue can sit on a thread whose event
 * loop is busy (the HTTP thread running a slow read), and strict FIFO then
 * made every worker wait for that loop: the "held by: unknown" convoys.
 * The skipped waiter keeps its ticket and stays first in line.
 */
export const SQLITE_WRITE_HANDOFF_GRACE_MS = 50;

function enqueueWrite(view: Int32Array, label: string): WriteRequest {
  const owner = currentOwnerToken();
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    const slot = QUEUE_START + index * SLOT_CELLS;
    if (Atomics.compareExchange(view, slot, 0, owner) !== 0) continue;
    const waitingSince = beginMutexWait(view);
    writeLabel(view, slot + SLOT_LABEL_OFFSET, label);
    Atomics.store(view, slot + 2, PRIORITY_WRITE_LABELS.has(label) ? 1 : 0);
    let ticket = Atomics.add(view, TICKET_INDEX, 1) + 1;
    if ((ticket | 0) === 0) ticket = Atomics.add(view, TICKET_INDEX, 1) + 1;
    Atomics.store(view, slot + 1, ticket);
    Atomics.notify(view, OWNER_INDEX);
    return { slot, waitingSince };
  }
  throw busyError();
}

function abandonWrite(view: Int32Array, request: WriteRequest): void {
  Atomics.store(view, request.slot + 1, 0);
  Atomics.store(view, request.slot + 2, 0);
  Atomics.store(view, request.slot, 0);
  Atomics.sub(view, WAITING_WRITERS_INDEX, 1);
  Atomics.notify(view, OWNER_INDEX);
}

function freeForMs(view: Int32Array, now: number): number {
  const releasedSeconds = Atomics.load(view, LAST_RELEASED_AT_SECONDS_INDEX);
  if (releasedSeconds <= 0) return Infinity;
  return now - (releasedSeconds * 1000 + Atomics.load(view, LAST_RELEASED_AT_MILLISECOND_INDEX));
}

function firstInLine(view: Int32Array, request: WriteRequest): boolean {
  const ticket = Atomics.load(view, request.slot + 1);
  const priority = Atomics.load(view, request.slot + 2);
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    const slot = QUEUE_START + index * SLOT_CELLS;
    if (slot === request.slot || Atomics.load(view, slot) === 0) continue;
    const other = Atomics.load(view, slot + 1);
    // Zero means another thread is publishing a request. It will notify us.
    if (other === 0) return false;
    const otherPriority = Atomics.load(view, slot + 2);
    if (otherPriority < priority) continue;
    if (otherPriority > priority) return false;
    // Signed subtraction also preserves order across the ticket counter wrap.
    if (((other - ticket) | 0) < 0) return false;
  }
  return true;
}

function grantWrite(view: Int32Array, request: WriteRequest): boolean {
  if (Atomics.load(view, OWNER_INDEX) !== 0) return false;
  const headStalled = freeForMs(view, Date.now()) >= SQLITE_WRITE_HANDOFF_GRACE_MS;
  if (!headStalled && !firstInLine(view, request)) return false;
  if (Atomics.compareExchange(view, OWNER_INDEX, 0, currentOwnerToken()) !== 0) return false;
  Atomics.store(view, HELD_SLOT_INDEX, request.slot);
  tls.holds = 1;
  recordMutexAcquired(view, request.waitingSince);
  return true;
}

export const SLOW_SQLITE_WRITE_WAIT_MS = 5_000;
const WAIT_POLL_MS = 100;

function holderLabel(view: Int32Array): string {
  const slot = Atomics.load(view, HELD_SLOT_INDEX);
  return statsLabel(slot ? readLabel(view, slot + SLOT_LABEL_OFFSET) : null);
}

/** Label of the oldest queued writer other than `self`: who a free mutex is being handed to. */
function oldestWaiterLabel(view: Int32Array, self: number): string | null {
  let oldestSlot = 0;
  let oldestTicket = 0;
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    const slot = QUEUE_START + index * SLOT_CELLS;
    if (slot === self || Atomics.load(view, slot) === 0) continue;
    const ticket = Atomics.load(view, slot + 1);
    if (ticket === 0) continue;
    if (oldestSlot === 0 || ((ticket - oldestTicket) | 0) < 0) {
      oldestSlot = slot;
      oldestTicket = ticket;
    }
  }
  return oldestSlot ? readLabel(view, oldestSlot + SLOT_LABEL_OFFSET) : null;
}

/**
 * Holders seen while one writer waited, so a slow wait names who blocked it.
 * Time with the mutex free but handed to an older waiter is `handoff:<label>`.
 * A waiter looks every 100 ms; what is over between two looks, its own thread
 * was doing something else and the holder is not to blame.
 */
class WaitObserver {
  private readonly holders = new Map<string, number>();
  private lastLabel: string | null = null;
  private lastAt = Date.now();

  constructor(private readonly slot: number) {}

  observe(view: Int32Array): void {
    const now = Date.now();
    const elapsed = now - this.lastAt;
    if (elapsed > WAIT_POLL_MS * 5) this.add("own thread busy", elapsed);
    else if (this.lastLabel) this.add(this.lastLabel, elapsed);
    if (Atomics.load(view, OWNER_INDEX) !== 0) {
      this.lastLabel = holderLabel(view);
    } else {
      const next = oldestWaiterLabel(view, this.slot);
      this.lastLabel = next ? `handoff:${statsLabel(next)}` : null;
    }
    this.lastAt = now;
  }

  private add(holder: string, ms: number): void {
    this.holders.set(holder, (this.holders.get(holder) ?? 0) + ms);
  }

  report(label: string, waitingSince: number, outcome: "acquired" | "timed out"): void {
    const waitedMs = Date.now() - waitingSince;
    if (waitedMs < SLOW_SQLITE_WRITE_WAIT_MS) return;
    const holders = [...this.holders].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([holder, ms]) => `${holder} ~${ms}ms`).join(", ");
    console.warn(`[SQLITE-WRITE] ${statsLabel(label)} waited ${waitedMs}ms for the writer mutex (${outcome}); held by: ${holders || "nobody (woken late)"}`);
  }
}

function beginMutexWait(view: Int32Array): number {
  const depth = Atomics.add(view, WAITING_WRITERS_INDEX, 1) + 1;
  atomicMax(view, MAX_QUEUE_DEPTH_INDEX, depth + (Atomics.load(view, OWNER_INDEX) !== 0 ? 1 : 0));
  return Date.now();
}

function recordMutexAcquired(view: Int32Array, waitingSince: number | null): void {
  const waitedMs = waitingSince == null
    ? 0
    : Math.min(0x7fffffff, Math.max(0, Date.now() - waitingSince));
  if (waitingSince != null) Atomics.sub(view, WAITING_WRITERS_INDEX, 1);
  const acquiredAt = Date.now();
  Atomics.store(view, ACQUIRED_AT_MILLISECOND_INDEX, acquiredAt % 1000);
  Atomics.store(view, ACQUIRED_AT_SECONDS_INDEX, Math.floor(acquiredAt / 1000));
  Atomics.add(view, GRANTS_INDEX, 1);
  Atomics.add(view, TOTAL_WAIT_MS_INDEX, Math.min(waitedMs, 0x7fffffff));
  Atomics.store(view, CURRENT_WAIT_MS_INDEX, Math.min(waitedMs, 0x7fffffff));
  atomicMax(view, MAX_WAIT_MS_INDEX, waitedMs);
}

function recordMutexReleased(view: Int32Array): { label: string; heldMs: number } | null {
  const acquiredAt = Atomics.exchange(view, ACQUIRED_AT_SECONDS_INDEX, 0);
  const millisecond = Atomics.exchange(view, ACQUIRED_AT_MILLISECOND_INDEX, 0);
  const waitedMs = Math.max(0, Atomics.exchange(view, CURRENT_WAIT_MS_INDEX, 0));
  if (acquiredAt > 0) {
    const releasedAt = Date.now();
    const heldMs = Math.max(0, releasedAt - (acquiredAt * 1000 + millisecond));
    const slot = Atomics.load(view, HELD_SLOT_INDEX);
    const label = slot ? readLabel(view, slot + SLOT_LABEL_OFFSET) : null;
    const normalizedLabel = statsLabel(label);
    Atomics.store(view, LAST_RELEASED_AT_SECONDS_INDEX, Math.floor(releasedAt / 1000));
    Atomics.store(view, LAST_RELEASED_AT_MILLISECOND_INDEX, releasedAt % 1000);
    Atomics.store(view, LAST_HOLD_MS_INDEX, Math.min(heldMs, 0x7fffffff));
    saturatedAdd(view, TOTAL_HOLD_MS_INDEX, heldMs);
    recordLabelHoldStats(view, normalizedLabel, Math.min(heldMs, 0x7fffffff), waitedMs);
    if (heldMs >= Atomics.load(view, MAX_HOLD_MS_INDEX)) {
      writeLabel(view, LONGEST_LABEL_INDEX, normalizedLabel);
      atomicMax(view, MAX_HOLD_MS_INDEX, heldMs);
    }
    return { label: normalizedLabel, heldMs };
  }
  return null;
}

function releaseMutexOwner(
  view: Int32Array,
  ownerToken: number,
  exited = false,
): { released: boolean; budgetError: SqliteWriteHoldBudgetError | null } {
  // Mark the owner as releasing before clearing its timestamp. A direct
  // owner-to-zero CAS lets a waiting worker acquire between those operations
  // and the old owner then wipes the new owner's start time.
  const observed = Atomics.compareExchange(view, OWNER_INDEX, ownerToken, -ownerToken);
  if (observed !== ownerToken && !(exited && observed === -ownerToken)) {
    return { released: false, budgetError: null };
  }
  const releaseInfo = recordMutexReleased(view);
  const slot = Atomics.exchange(view, HELD_SLOT_INDEX, 0);
  if (slot) {
    Atomics.store(view, slot + 1, 0);
    Atomics.store(view, slot + 2, 0);
    Atomics.store(view, slot, 0);
  }
  Atomics.store(view, OWNER_INDEX, 0);
  Atomics.notify(view, OWNER_INDEX);
  const budgetError = releaseInfo
    ? checkHoldBudget(releaseInfo.label, releaseInfo.heldMs, exited)
    : null;
  return { released: true, budgetError };
}

export function sqliteWriteMutexDiagnostics(): {
  held: boolean;
  ownerToken: number | null;
  heldForMs: number;
  queueDepth: number;
  grants: number;
  averageWaitMs: number;
  maxWaitMs: number;
  maxQueueDepth: number;
  totalHoldMs: number;
  averageHoldMs: number;
  longestHoldMs: number;
  heldByLabel: string | null;
  longestHoldLabel: string | null;
  waitingLabels: string[];
  byLabel: SqliteWriteLabelStats[];
} {
  const view = mutexView();
  const rawOwnerToken = Atomics.load(view, OWNER_INDEX);
  const ownerToken = Math.abs(rawOwnerToken);
  const acquiredAt = Atomics.load(view, ACQUIRED_AT_SECONDS_INDEX);
  const millisecond = Atomics.load(view, ACQUIRED_AT_MILLISECOND_INDEX);
  const grants = Math.max(0, Atomics.load(view, GRANTS_INDEX));
  const totalWaitMs = Math.max(0, Atomics.load(view, TOTAL_WAIT_MS_INDEX));
  const totalHoldMs = Math.max(0, Atomics.load(view, TOTAL_HOLD_MS_INDEX));
  const heldSlot = Atomics.load(view, HELD_SLOT_INDEX);
  const waitingLabels: string[] = [];
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    const slot = QUEUE_START + index * SLOT_CELLS;
    if (slot !== heldSlot && Atomics.load(view, slot) !== 0) {
      waitingLabels.push(readLabel(view, slot + SLOT_LABEL_OFFSET) || "unlabelled");
    }
  }
  const byLabel: SqliteWriteLabelStats[] = [];
  for (let i = 0; i < LABEL_STATS_CAPACITY; i++) {
    const base = LABEL_STATS_START + i * LABEL_STAT_CELLS;
    if (Atomics.load(view, base) === 0) continue;
    const labelGrants = Math.max(0, Atomics.load(view, base + 1));
    if (labelGrants === 0) continue;
    const labelTotalHoldMs = Math.max(0, Atomics.load(view, base + 2));
    const labelMaxHoldMs = Math.max(0, Atomics.load(view, base + 3));
    const labelTotalWaitMs = Math.max(0, Atomics.load(view, base + 4));
    const labelMaxWaitMs = Math.max(0, Atomics.load(view, base + 5));
    const label = readLabel(view, base + 6, LABEL_STAT_LABEL_CELLS) || "unlabelled";
    byLabel.push({
      label,
      grants: labelGrants,
      totalHoldMs: labelTotalHoldMs,
      maxHoldMs: labelMaxHoldMs,
      p95HoldMs: estimateHistogramP95Ms(view, base, labelGrants, labelMaxHoldMs),
      averageHoldMs: Number((labelTotalHoldMs / labelGrants).toFixed(2)),
      totalWaitMs: labelTotalWaitMs,
      maxWaitMs: labelMaxWaitMs,
      averageWaitMs: Number((labelTotalWaitMs / labelGrants).toFixed(2)),
    });
  }
  byLabel.sort((left, right) =>
    right.totalHoldMs - left.totalHoldMs
    || right.maxHoldMs - left.maxHoldMs
    || right.grants - left.grants
    || left.label.localeCompare(right.label),
  );
  return {
    held: rawOwnerToken !== 0,
    ownerToken: ownerToken || null,
    heldForMs: rawOwnerToken !== 0 && acquiredAt > 0
      ? Math.max(0, Date.now() - (acquiredAt * 1000 + millisecond))
      : 0,
    queueDepth: Math.max(0, Atomics.load(view, WAITING_WRITERS_INDEX)),
    grants,
    averageWaitMs: grants === 0 ? 0 : Math.round(totalWaitMs / grants),
    maxWaitMs: Math.max(0, Atomics.load(view, MAX_WAIT_MS_INDEX)),
    maxQueueDepth: Math.max(0, Atomics.load(view, MAX_QUEUE_DEPTH_INDEX)),
    totalHoldMs,
    averageHoldMs: grants === 0 ? 0 : Number((totalHoldMs / grants).toFixed(2)),
    longestHoldMs: Math.max(0, Atomics.load(view, MAX_HOLD_MS_INDEX)),
    heldByLabel: heldSlot ? readLabel(view, heldSlot + SLOT_LABEL_OFFSET) : null,
    longestHoldLabel: readLabel(view, LONGEST_LABEL_INDEX),
    waitingLabels,
    byLabel,
  };
}

/** One-line writer state for slow-path logs: who holds it, for how long, and who queues behind it. */
export function describeSqliteWriter(): string {
  const state = sqliteWriteMutexDiagnostics();
  const holder = state.held
    ? `held by ${statsLabel(state.heldByLabel)} for ${state.heldForMs}ms`
    : "free";
  const waiting = state.waitingLabels.length > 0
    ? `; ${state.waitingLabels.length} waiting (${state.waitingLabels.slice(0, 5).map(statsLabel).join(", ")})`
    : "";
  return `writer ${holder}${waiting}`;
}

export function tryAcquireSqliteWriteMutex(label = "synchronous write"): boolean {
  if (holdsSqliteWriteMutex()) {
    tls.holds += 1;
    return true;
  }
  const view = mutexView();
  if (Atomics.load(view, OWNER_INDEX) !== 0) return false;
  // Admission uses the actual tickets below. A worker can die between updating
  // a diagnostic counter and publishing/removing its ticket.
  const request = enqueueWrite(view, label);
  if (grantWrite(view, request)) return true;
  abandonWrite(view, request);
  return false;
}

export function acquireSqliteWriteMutexSync(timeoutMs: number = 15_000, label = "synchronous write"): void {
  if (holdsSqliteWriteMutex()) {
    tls.holds += 1;
    return;
  }
  // Waiting here would prevent the unrelated async owner on this thread
  // from resuming and releasing its lock.
  if (tls.holds > 0) throw busyError();
  const lock = mutexView();
  const deadline = timeoutMs == null ? null : Date.now() + Math.max(0, timeoutMs);
  const request = enqueueWrite(lock, label);
  const observer = new WaitObserver(request.slot);
  while (true) {
    const observedOwner = Atomics.load(lock, OWNER_INDEX);
    observer.observe(lock);
    if (grantWrite(lock, request)) {
      observer.report(label, request.waitingSince, "acquired");
      return;
    }
    const remaining = deadline == null ? Infinity : deadline - Date.now();
    if (remaining <= 0) {
      abandonWrite(lock, request);
      observer.report(label, request.waitingSince, "timed out");
      throw busyError();
    }
    const waitMs = Number.isFinite(remaining) ? Math.min(remaining, 1_000_000) : undefined;
    Atomics.wait(lock, OWNER_INDEX, observedOwner, Math.min(waitMs ?? WAIT_POLL_MS, WAIT_POLL_MS));
  }
}

export async function acquireSqliteWriteMutexAsync(label = "asynchronous write", context: symbol | null = null): Promise<void> {
  // Unrelated async writers on the same thread must take turns. The wrapper
  // recognizes nested calls through AsyncLocalStorage before reaching here.
  const lock = mutexView();
  const request = enqueueWrite(lock, label);
  const observer = new WaitObserver(request.slot);
  while (true) {
    const observedOwner = Atomics.load(lock, OWNER_INDEX);
    observer.observe(lock);
    if (grantWrite(lock, request)) {
      tls.context = context;
      observer.report(label, request.waitingSince, "acquired");
      return;
    }
    const waitAsync = (Atomics as typeof Atomics & {
      waitAsync?: (typedArray: Int32Array, index: number, value: number, timeout?: number) => (
        { async: false; value: "ok" | "not-equal" | "timed-out" }
        | { async: true; value: Promise<"ok" | "timed-out"> }
      );
    }).waitAsync;
    if (typeof waitAsync === "function") {
      const result = waitAsync(lock, OWNER_INDEX, observedOwner, WAIT_POLL_MS);
      if (result.async) {
        await result.value;
      }
    } else {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

export function releaseSqliteWriteMutex(options?: { suppressBudgetThrow?: boolean }): void {
  if (tls.holds <= 0) return;
  tls.holds -= 1;
  if (tls.holds > 0) return;
  tls.context = null;
  const lock = mutexView();
  const { budgetError } = releaseMutexOwner(lock, currentOwnerToken());
  if (budgetError && !options?.suppressBudgetThrow) {
    throw budgetError;
  }
}

/** Release a lock owned by a worker that has physically exited. */
export function forceReleaseSqliteWriteMutexOwner(ownerToken: number): boolean {
  if (!Number.isInteger(ownerToken) || ownerToken <= 0) return false;
  const lock = mutexView();
  // A worker can exit after marking itself as releasing. Only its supervisor,
  // after physical exit, may finish that interrupted release.
  const { released } = releaseMutexOwner(lock, ownerToken, true);
  let removed = false;
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    const slot = QUEUE_START + index * SLOT_CELLS;
    if (Atomics.load(lock, slot) === ownerToken) {
      abandonWrite(lock, { slot, waitingSince: 0 });
      removed = true;
    }
  }
  return released || removed;
}

/**
 * Run a synchronous SQLite write with the process mutex held.
 *
 * Workers block until they own the mutex (Lidarr command threads). The HTTP
 * thread never blocks: its callers must await the asynchronous write gate.
 */
export function withSqliteWriteMutexSync<T>(work: () => T, label = "synchronous write"): T {
  const nested = holdsSqliteWriteMutex();
  if (!nested) {
    if (isMainThread) {
      if (!tryAcquireSqliteWriteMutex(label)) throw busyError();
    } else {
      acquireSqliteWriteMutexSync(15_000, label);
    }
  }
  let workFailed = false;
  try {
    return work();
  } catch (error) {
    workFailed = true;
    throw error;
  } finally {
    if (!nested) {
      releaseSqliteWriteMutex({ suppressBudgetThrow: workFailed });
    }
  }
}

/** Async HTTP/scheduler writes: wait without freezing the event loop. */
export async function withSqliteWriteMutexAsync<T>(work: () => T | Promise<T>, label = "asynchronous write"): Promise<T> {
  if (holdsSqliteWriteMutex()) return work();
  const context = Symbol(label);
  await acquireSqliteWriteMutexAsync(label, context);
  let workFailed = false;
  try {
    const result = writeContext.run(context, work);
    // Release synchronous work before yielding. Keeping an empty write section
    // locked for another microtask can collide with an unrelated worker callback.
    return result instanceof Promise ? await result : result;
  } catch (error) {
    workFailed = true;
    throw error;
  } finally {
    releaseSqliteWriteMutex({ suppressBudgetThrow: workFailed });
  }
}
