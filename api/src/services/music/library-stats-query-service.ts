import type { LibraryStatsContract } from "../../contracts/catalog.js";
import { sqliteWritePressure } from "../../database/sqlite-write-mutex.js";
import { appEvents, AppEvent, type CommandEventPayload } from "../commands/app-events.js";
import { runRead } from "../database/read-workers.js";

export class LibraryStatsQueryService {
  private static readonly SNAPSHOT_TTL_MS = 10_000;
  /** A count rests this many times what it took beyond a second. Refreshing the library changes it all day long. */
  private static readonly REST_FACTOR = 10;
  private static readonly CHEAP_COUNT_MS = 1_000;
  private static readonly MAX_REST_MS = 5 * 60_000;
  private static cachedSnapshot: { value: LibraryStatsContract; createdAtMs: number; restUntilMs: number } | null = null;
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
      const now = Date.now();
      if (
        now - cached.createdAtMs >= this.SNAPSHOT_TTL_MS
        && now >= cached.restUntilMs
        && !sqliteWritePressure(now)
      ) {
        void this.scheduleRefresh().catch((error) => console.warn("[STATS] Background stats refresh failed:", error));
      }
      return cached.value;
    }
    return this.scheduleRefresh();
  }

  private static scheduleRefresh(): Promise<LibraryStatsContract> {
    this.pending ??= this.refresh().finally(() => { this.pending = null; });
    return this.pending;
  }

  private static async refresh(): Promise<LibraryStatsContract> {
    const generation = this.generation;
    const resetGeneration = this.resetGeneration;
    const startedAtMs = Date.now();
    const value = await runRead("libraryStats");
    const now = Date.now();
    if (resetGeneration === this.resetGeneration) {
      this.cachedSnapshot = {
        value,
        createdAtMs: generation === this.generation ? now : 0,
        restUntilMs: now + Math.min(Math.max(0, now - startedAtMs - this.CHEAP_COUNT_MS) * this.REST_FACTOR, this.MAX_REST_MS),
      };
    }
    return value;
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
