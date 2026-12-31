/**
 * Threads that answer the reads behind lists, pages and status.
 *
 * better-sqlite3 is synchronous: a query that has to wait for a hard disk stops
 * every other request on the thread it runs on. Each worker has its own
 * read-only connection. Three lanes keep slow reads from blocking quick ones:
 * one status thread, six page threads, and one heavy thread for library-wide
 * stats/mixes/scans. A read of minutes gets a thread of its own.
 */
import { Worker } from "node:worker_threads";
import { sqliteWriteMutexWorkerData } from "../../database/sqlite-write-mutex.js";
import { resolveWorkerEntry } from "../../utils/worker-entry.js";
import { diskAdmissionWorkerData } from "../commands/disk-admission.js";
import { mediaFileLockWorkerData } from "../mediafiles/media-file-lock.js";
import { providerRequestWorkerData } from "../providers/provider-request-state.js";
import type { ReadName, ReadQueries } from "./read-queries.js";
import type { ReadReply, ReadRequest } from "./read-worker-entry.js";

const PAGE_THREADS = 6;
const STATUS_READS: ReadonlySet<ReadName> = new Set(["queueCounts", "activeProgress", "health", "providerAuth", "statusOverview"]);
const HEAVY_READS: ReadonlySet<ReadName> = new Set([
  "libraryStats",
  "libraryMixes",
  "libraryMix",
  "unmatchedArtists",
  "staleReleases",
  "replay",
  "derivativeMatches",
  "identifiedFiles",
  "editionReleaseGroups",
]);
/** These look at every file of a library or an artist, which takes minutes on a hard disk. */
const LONG_READS: ReadonlySet<ReadName> = new Set(["unmonitoredFiles", "creditedAlbums", "renameActions"]);

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
type ReadWorker = { thread: Worker; pending: Map<number, Pending> };

const pageReaders = new Set<ReadWorker>();
const statusReaders = new Set<ReadWorker>();
const heavyReaders = new Set<ReadWorker>();
const longReaders = new Set<ReadWorker>();
let active = false;
let nextId = 1;

function spawnReadWorker(group: Set<ReadWorker>): ReadWorker {
  const { entry, workerData } = resolveWorkerEntry(import.meta.url, "read-worker-entry", {
    ...sqliteWriteMutexWorkerData(),
    ...mediaFileLockWorkerData(),
    ...diskAdmissionWorkerData(),
    ...providerRequestWorkerData(),
  });
  const worker: ReadWorker = { thread: new Worker(entry, { workerData }), pending: new Map() };
  worker.thread.on("message", (reply: ReadReply) => {
    const pending = worker.pending.get(reply.id);
    if (!pending) return;
    worker.pending.delete(reply.id);
    if ("error" in reply) pending.reject(new Error(reply.error));
    else pending.resolve(reply.value);
  });
  worker.thread.on("error", (error) => console.error("[ReadWorker] stopped by an error:", error));
  worker.thread.on("exit", () => {
    group.delete(worker);
    for (const pending of worker.pending.values()) pending.reject(new Error("The read worker stopped"));
  });
  group.add(worker);
  return worker;
}

function startShortReaders(): void {
  while (pageReaders.size < PAGE_THREADS) spawnReadWorker(pageReaders);
  if (statusReaders.size === 0) spawnReadWorker(statusReaders);
  if (heavyReaders.size === 0) spawnReadWorker(heavyReaders);
}

function laneForRead(name: ReadName): Set<ReadWorker> {
  if (STATUS_READS.has(name)) return statusReaders;
  if (HEAVY_READS.has(name)) return heavyReaders;
  return pageReaders;
}

function dispatch(name: ReadName, args: unknown[]): Promise<unknown> {
  const long = LONG_READS.has(name);
  if (!long) startShortReaders();
  const worker = long
    ? spawnReadWorker(longReaders)
    : [...laneForRead(name)].reduce((least, candidate) => candidate.pending.size < least.pending.size ? candidate : least);
  const id = nextId++;
  const answer = new Promise<unknown>((resolve, reject) => {
    worker.thread.postMessage({ id, name, args } satisfies ReadRequest);
    worker.pending.set(id, { resolve, reject });
  });
  return long ? answer.finally(() => worker.thread.terminate()) : answer;
}

const running = new Map<string, { answer: Promise<unknown>; next?: Promise<unknown> }>();

/**
 * The same question at most twice: one that is being answered, and one that
 * waits to see what changed since. Every open page asks again on each change
 * and after a timeout, and on a busy disk those questions used to pile up
 * until no page got an answer.
 */
function dispatchOnce(name: ReadName, args: unknown[]): Promise<unknown> {
  const key = JSON.stringify([name, args]);
  const current = running.get(key);
  if (current) {
    const again = () => start();
    return current.next ??= current.answer.then(again, again);
  }
  return start();

  function start(): Promise<unknown> {
    const entry: { answer: Promise<unknown>; next?: Promise<unknown> } = { answer: dispatch(name, args) };
    running.set(key, entry);
    const finish = () => { if (!entry.next) running.delete(key); };
    entry.answer.then(finish, finish);
    return entry.answer;
  }
}

/** Runs one of READ_QUERIES off this thread, or in place when no server started the workers (tests, scripts). */
export async function runRead<Name extends ReadName>(
  name: Name,
  ...args: Parameters<ReadQueries[Name]>
): Promise<Awaited<ReturnType<ReadQueries[Name]>>> {
  if (!active) {
    const { READ_QUERIES } = await import("./read-queries.js");
    return (READ_QUERIES[name] as (...values: unknown[]) => any)(...args);
  }
  return dispatchOnce(name, args) as Promise<Awaited<ReturnType<ReadQueries[Name]>>>;
}

/**
 * Reads the details of a page in one part per page thread. On a hard disk most
 * of the time goes to waiting, and the threads wait at once: on a busy pool of
 * three disks a block took 220 ms one by one, 120 ms with three readers and 55 ms with six.
 */
export async function readInParts<Item>(ids: number[], read: (ids: number[]) => Promise<Item[]>): Promise<Item[]> {
  const size = Math.max(1, Math.ceil(ids.length / PAGE_THREADS));
  const parts = Array.from({ length: Math.ceil(ids.length / size) }, (_, part) => ids.slice(part * size, (part + 1) * size));
  return (await Promise.all(parts.map(read))).flat();
}

export function startReadWorkers(): void {
  active = true;
  startShortReaders();
}

export function stopReadWorkers(): void {
  active = false;
  for (const { thread } of [...pageReaders, ...statusReaders, ...heavyReaders, ...longReaders]) void thread.terminate();
}
