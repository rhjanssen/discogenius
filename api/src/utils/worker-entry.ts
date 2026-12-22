import path from "node:path";
import { fileURLToPath } from "node:url";

const BOOTSTRAP = "../services/commands/worker/command-worker-bootstrap.mjs";

/**
 * How to spawn the worker module `name` that lives beside `moduleUrl`.
 * Compiled code runs its `.js` directly. From TypeScript source, tsx's loader
 * does not reach worker threads, so the bootstrap registers it first.
 */
export function resolveWorkerEntry(
  moduleUrl: string,
  name: string,
  workerData: Record<string, unknown>,
): { entry: string; workerData: Record<string, unknown> } {
  if (!moduleUrl.endsWith(".ts")) {
    return { entry: fileURLToPath(new URL(`./${name}.js`, moduleUrl)), workerData };
  }
  return {
    entry: path.join(path.dirname(fileURLToPath(import.meta.url)), BOOTSTRAP),
    workerData: { ...workerData, __entry: new URL(`./${name}.ts`, moduleUrl).href },
  };
}
