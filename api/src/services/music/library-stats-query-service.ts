import { db } from "../../database.js";
import type { LibraryStatsContract } from "../../contracts/catalog.js";
import { appEvents, AppEvent, type CommandEventPayload } from "../commands/app-events.js";
import { readLibraryStats } from "./library-stats-reader.js";

export class LibraryStatsQueryService {
  private static readonly SNAPSHOT_TTL_MS = 10_000;
  private static cachedSnapshot: { value: LibraryStatsContract; createdAtMs: number } | null = null;
  private static pending: Promise<LibraryStatsContract> | null = null;
  private static generation = 0;
  private static resetGeneration = 0;

  static clearCache(): void {
    this.generation++;
    this.resetGeneration++;
    this.cachedSnapshot = null;
  }

  /**
   * Mutations make the last snapshot stale, but do not make it unusable.
   * A scan emits hundreds of file events; dropping the snapshot on each one
   * forces every dashboard poll to await a new recount.
   */
  static invalidateCache(): void {
    this.generation++;
    if (this.cachedSnapshot) this.cachedSnapshot.createdAtMs = 0;
  }

  static async getSnapshot(): Promise<LibraryStatsContract> {
    const cached = this.cachedSnapshot;
    if (cached) {
      if (Date.now() - cached.createdAtMs >= this.SNAPSHOT_TTL_MS) {
        void this.scheduleRefresh().catch((error) => console.warn("[STATS] Background stats refresh failed:", error));
      }
      return cached.value;
    }
    return this.computeSnapshotSync();
  }

  private static computeSnapshotSync(): LibraryStatsContract {
    const generation = this.generation;
    const resetGeneration = this.resetGeneration;
    const value = db.transaction(() => readLibraryStats(db)).deferred();
    if (resetGeneration === this.resetGeneration) {
      this.cachedSnapshot = {
        value,
        createdAtMs: generation === this.generation ? Date.now() : 0,
      };
    }
    return value;
  }

  private static scheduleRefresh(): Promise<LibraryStatsContract> {
    if (this.pending) return this.pending;
    this.pending = new Promise<LibraryStatsContract>((resolve, reject) => {
      setImmediate(() => {
        try {
          resolve(this.computeSnapshotSync());
        } catch (error) {
          reject(error);
        }
      });
    }).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }
}

// Keep the server-side snapshot coherent with mutations performed by command
// workers as well as direct file/config operations. Worker events are bridged
// back onto this main-thread emitter by the worker protocol.
const invalidateLibraryStats = () => LibraryStatsQueryService.invalidateCache();
appEvents.on(AppEvent.ARTIST_REFRESH_COMPLETE, invalidateLibraryStats);
appEvents.on(AppEvent.ARTIST_SCANNED, invalidateLibraryStats);
appEvents.on(AppEvent.CONFIG_UPDATED, invalidateLibraryStats);
appEvents.on(AppEvent.LIBRARY_UPDATED, invalidateLibraryStats);
appEvents.on(AppEvent.FILE_ADDED, invalidateLibraryStats);
appEvents.on(AppEvent.FILE_DELETED, invalidateLibraryStats);
appEvents.on(AppEvent.FILE_UPGRADED, invalidateLibraryStats);
appEvents.on(AppEvent.COMMAND_UPDATED, (event: CommandEventPayload) => {
  if (
    event.status === "completed"
    || event.status === "failed"
    || event.status === "cancelled"
  ) {
    invalidateLibraryStats();
  }
});
