import { parentPort } from "node:worker_threads";
import { db } from "../../database.js";
import { catalogProviderRegistry } from "../catalog/index.js";
import { READ_QUERIES, type ReadName } from "./read-queries.js";

export interface ReadRequest {
  id: number;
  name: ReadName;
  args: unknown[];
}

export type ReadReply = { id: number; value: unknown } | { id: number; error: string };

const port = parentPort!;
db.pragma("query_only = ON");

async function answer({ id, name, args }: ReadRequest): Promise<void> {
  try {
    // The catalog setting may have changed on the main thread.
    catalogProviderRegistry.refreshFromConfig();
    const read = READ_QUERIES[name] as (...values: unknown[]) => unknown;
    port.postMessage({ id, value: await read(...args) } satisfies ReadReply);
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies ReadReply);
  }
}

port.on("message", (request: ReadRequest) => { void answer(request); });
