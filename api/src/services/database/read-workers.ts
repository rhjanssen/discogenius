/**
 * Threads that answer the reads behind lists, pages and status.
 *
 * better-sqlite3 is synchronous: a query that has to wait for a hard disk stops
 * every other request on the thread it runs on. Each worker has its own
 * read-only connection. Two of them, so one slow page does not hold up the
 * queue and status polls.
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

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
type ReadWorker = { thread: Worker; pending: Map<number, Pending> };

const workers: ReadWorker[] = [];
let active = false;
let nextId = 1;

function spawnReadWorker(): void {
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
    workers.splice(workers.indexOf(worker), 1);
    for (const pending of worker.pending.values()) pending.reject(new Error("The read worker stopped"));
  });
  worker.thread.unref();
  workers.push(worker);
}

function dispatch(name: ReadName, args: unknown[]): Promise<unknown> {
  while (workers.length < READ_THREADS) spawnReadWorker();
  const worker = workers.reduce((least, candidate) => candidate.pending.size < least.pending.size ? candidate : least);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    worker.pending.set(id, { resolve, reject });
    worker.thread.postMessage({ id, name, args } satisfies ReadRequest);
  });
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
  while (workers.length < READ_THREADS) spawnReadWorker();
}

export function stopReadWorkers(): void {
  active = false;
  for (const { thread } of workers) void thread.terminate();
}
