/**
 * Threads that answer the reads behind lists, pages and status.
 *
 * better-sqlite3 is synchronous: a query that has to wait for a hard disk stops
 * every other request on the thread it runs on. Each worker has its own
 * read-only connection. Two of them, so one slow page does not hold up the
 * queue and status polls. A read of minutes gets a thread of its own.
 */
import { Worker } from "node:worker_threads";
import { sqliteWriteMutexWorkerData } from "../../database/sqlite-write-mutex.js";
import { resolveWorkerEntry } from "../../utils/worker-entry.js";
import { diskAdmissionWorkerData } from "../commands/disk-admission.js";
import { mediaFileLockWorkerData } from "../mediafiles/media-file-lock.js";
import { providerRequestWorkerData } from "../providers/provider-request-state.js";
import type { ReadName, ReadQueries } from "./read-queries.js";
import type { ReadReply, ReadRequest } from "./read-worker-entry.js";

const READ_THREADS = 2;
/** These look at every file of a library or an artist, which takes minutes on a hard disk. */
const LONG_READS: ReadonlySet<ReadName> = new Set(["unmonitoredFiles", "renameActions"]);

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
type ReadWorker = { thread: Worker; pending: Map<number, Pending> };

const workers = new Set<ReadWorker>();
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
  while (workers.size < READ_THREADS) spawnReadWorker(workers);
}

function dispatch(name: ReadName, args: unknown[]): Promise<unknown> {
  const long = LONG_READS.has(name);
  if (!long) startShortReaders();
  const worker = long
    ? spawnReadWorker(longReaders)
    : [...workers].reduce((least, candidate) => candidate.pending.size < least.pending.size ? candidate : least);
  const id = nextId++;
  const answer = new Promise<unknown>((resolve, reject) => {
    worker.thread.postMessage({ id, name, args } satisfies ReadRequest);
    worker.pending.set(id, { resolve, reject });
  });
  return long ? answer.finally(() => worker.thread.terminate()) : answer;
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
  return dispatch(name, args) as Promise<Awaited<ReturnType<ReadQueries[Name]>>>;
}

export function startReadWorkers(): void {
  active = true;
  startShortReaders();
}

export function stopReadWorkers(): void {
  active = false;
  for (const { thread } of [...workers, ...longReaders]) void thread.terminate();
}
