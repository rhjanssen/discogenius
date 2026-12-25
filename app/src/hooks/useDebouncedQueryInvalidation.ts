import { useCallback, useEffect, useRef } from "react";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useGlobalEvents, type GlobalEventPayload } from "@/hooks/useGlobalEvents";

/** After a refetch, events wait this many times what it took: a slow server is asked at most a tenth of the time. */
const REST_FACTOR = 10;
const MAX_REST_MS = 60_000;

interface UseDebouncedQueryInvalidationOptions {
  queryKeys: QueryKey[];
  globalEvents?: string[];
  windowEvents?: string[];
  debounceMs?: number;
  enabled?: boolean;
  /**
   * Optional predicate applied to global events before scheduling an
   * invalidation. Lets feeds ignore high-frequency events that cannot change
   * their data (e.g. per-second progress ticks).
   */
  globalEventFilter?: (event: GlobalEventPayload) => boolean;
}

export function useDebouncedQueryInvalidation({
  queryKeys,
  globalEvents,
  windowEvents,
  debounceMs = 300,
  enabled = true,
  globalEventFilter,
}: UseDebouncedQueryInvalidationOptions) {
  const queryClient = useQueryClient();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restUntilRef = useRef(0);
  // What the user did here shows at once, also when the server reports it a moment later.
  const byUserRef = useRef(false);
  const lastGlobalEvent = useGlobalEvents(enabled ? (globalEvents ?? []) : []);

  // Callers rebuild queryKeys every render; read them through a ref so
  // scheduleInvalidation stays referentially stable. Otherwise the effects
  // below re-run on every render and each refetch re-schedules the next one,
  // producing an endless invalidate/refetch loop.
  const queryKeysRef = useRef(queryKeys);
  queryKeysRef.current = queryKeys;

  // Same identity trap as queryKeys: callers pass inline filter functions.
  const globalEventFilterRef = useRef(globalEventFilter);
  globalEventFilterRef.current = globalEventFilter;

  const scheduleInvalidation = useCallback(() => {
    if (!enabled) {
      return;
    }

    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    const restMs = () => (byUserRef.current ? 0 : restUntilRef.current - Date.now());
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      // Invalidating cancels a fetch that runs. With changes coming in faster
      // than the server answers, no answer would ever arrive.
      if (restMs() > 0 || queryKeysRef.current.some((queryKey) => queryClient.isFetching({ queryKey }) > 0)) {
        scheduleInvalidation();
        return;
      }
      // invalidateQueries already refetches active queries; a follow-up
      // refetchQueries would cancel that in-flight fetch and start another.
      byUserRef.current = false;
      const startedAt = Date.now();
      void Promise.all(queryKeysRef.current.map((queryKey) => queryClient.invalidateQueries({ queryKey }))).then(() => {
        restUntilRef.current = Date.now() + Math.min((Date.now() - startedAt) * REST_FACTOR, MAX_REST_MS);
      });
    }, Math.max(debounceMs, restMs()));
  }, [debounceMs, enabled, queryClient]);

  useEffect(() => {
    if (!lastGlobalEvent) {
      return;
    }

    const filter = globalEventFilterRef.current;
    if (filter && !filter(lastGlobalEvent)) {
      return;
    }

    scheduleInvalidation();
  }, [lastGlobalEvent, scheduleInvalidation]);

  useEffect(() => {
    if (!enabled || !windowEvents?.length) {
      return;
    }

    const invalidateSoon = () => {
      byUserRef.current = true;
      scheduleInvalidation();
    };
    for (const eventName of windowEvents) {
      window.addEventListener(eventName, invalidateSoon);
    }

    return () => {
      for (const eventName of windowEvents) {
        window.removeEventListener(eventName, invalidateSoon);
      }
    };
  }, [enabled, scheduleInvalidation, windowEvents]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);
}
