import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/services/api";
import { useToast } from "@/hooks/useToast";
import { useGlobalEvents, type GlobalEventPayload, type CommandStatusRaw } from "@/hooks/useGlobalEvents";
import { dispatchActivityRefresh } from "@/utils/appEvents";
import { getManualImportTerminalNotice } from "@/providers/manualImportCommandEvent";
import {
  QueueStatusContext,
  type AddToQueueOptions,
  type QueueStatusContextType,
} from "@/providers/queueStatusContext";
import {
  buildProgressSnapshot,
  type QueueProgressEvent,
  createEmptyProgressState,
  deriveQueueStats,
  removeProgressSnapshot,
  upsertProgressSnapshots,
  type DownloadProgress,
  type QueueStatsSummary,
} from "@/queue/queueProgress";

type ProgressState = ReturnType<typeof createEmptyProgressState>;

type QueueGlobalJobEventData = {
  type?: unknown;
  status?: CommandStatusRaw;
};


const DEFAULT_STATS: QueueStatsSummary = {
  pending: 0,
  downloading: 0,
  completed: 0,
  failed: 0,
  total: 0,
};

/** The server reports every step of every running job: the totals follow at most this often. */
const EVENT_REFRESH_MS = 2_000;

const STRUCTURAL_QUEUE_UPDATE_STATUSES = new Set<CommandStatusRaw>(["queued", "started", "completed", "failed", "cancelled"]);

function getQueueGlobalJobEventData(data: unknown): QueueGlobalJobEventData | null {
  if (!data || typeof data !== "object") {
    return null;
  }

  return data as QueueGlobalJobEventData;
}

function isDownloadQueueJobType(value: unknown): boolean {
  const type = String(value || "");
  return type.startsWith("Download") || type === "ImportDownload";
}

function shouldRefreshQueueStatusForGlobalEvent(event: GlobalEventPayload): boolean {
  if (event.type === "queue.cleared" || event.type === "command.added" || event.type === "history.added") {
    return true;
  }

  const jobEventData = getQueueGlobalJobEventData(event.data);
  if (!jobEventData || !isDownloadQueueJobType(jobEventData.type)) {
    return false;
  }

  if (event.type === "command.deleted") {
    return true;
  }

  if (event.type !== "command.updated") {
    return false;
  }

  return jobEventData.status !== undefined && STRUCTURAL_QUEUE_UPDATE_STATUSES.has(jobEventData.status);
}


function removeTrackedProgress(state: ProgressState, jobId: number, providerId?: string | null): ProgressState {
  return removeProgressSnapshot(state, jobId, providerId);
}

function getProgressEventJobId(data: QueueProgressEvent | null | undefined): number {
  return Number(data?.jobId ?? data?.commandId);
}

function useQueueStatusContextValue(): QueueStatusContextType {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const toastRef = useRef(toast);
  const eventSourceRef = useRef<EventSource | null>(null);
  const isUnmountedRef = useRef(false);
  const isManualCloseRef = useRef(false);
  const statusBackoffRef = useRef(10_000);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sseReconnectAttemptsRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<QueueStatsSummary>(DEFAULT_STATS);
  const [isPaused, setIsPaused] = useState(false);
  const [downloadsDisabled, setDownloadsDisabled] = useState(false);
  const [waitMessage, setWaitMessage] = useState<string | undefined>();
  const [progressState, setProgressState] = useState<ProgressState>(createEmptyProgressState);
  const progressStateRef = useRef<ProgressState>(createEmptyProgressState());

  const invalidateQueueQueries = useCallback(() => {
    // invalidateQueries already refetches active queries; a follow-up
    // refetchQueries would cancel that in-flight fetch and start a duplicate.
    void queryClient.invalidateQueries({ queryKey: ["queue"] });
    void queryClient.invalidateQueries({ queryKey: ["queueHistoryFeed"] });
  }, [queryClient]);

  const updateProgressState = useCallback((updater: (previous: ProgressState) => ProgressState) => {
    const next = updater(progressStateRef.current);
    progressStateRef.current = next;
    setProgressState(next);
  }, []);

  const applyQueueStatus = useCallback((value: Awaited<ReturnType<typeof api.getQueueStatus>>) => {
    setIsPaused(Boolean(value?.isPaused));
    setDownloadsDisabled(Boolean(value?.downloadsDisabled));
    setWaitMessage(value?.waitMessage);
    setStats(deriveQueueStats(value));
    statusBackoffRef.current = 10_000;
    setLoading(false);
  }, []);

  const fetchQueueStatus = useCallback(async () => {
    try {
      const nextStatus = await api.getQueueStatus();
      if (isUnmountedRef.current) return;
      applyQueueStatus(nextStatus);
    } catch (error) {
      if (isUnmountedRef.current) return;
      console.error("Error fetching queue status:", error);
      statusBackoffRef.current = Math.min(statusBackoffRef.current * 2, 30_000);
      if (statusTimerRef.current) {
        clearTimeout(statusTimerRef.current);
      }
      statusTimerRef.current = setTimeout(() => {
        statusTimerRef.current = null;
        void fetchQueueStatus();
      }, statusBackoffRef.current);
      setLoading(false);
    }
  }, [applyQueueStatus]);

  const scheduleStatusRefresh = useCallback((delay: number) => {
    if (statusRefreshTimerRef.current) {
      if (delay > 0) return;
      clearTimeout(statusRefreshTimerRef.current);
    }

    statusRefreshTimerRef.current = setTimeout(() => {
      statusRefreshTimerRef.current = null;
      void fetchQueueStatus();
    }, delay);
  }, [fetchQueueStatus]);

  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  useEffect(() => {
    progressStateRef.current = progressState;
  }, [progressState]);

  const lastGlobalEvent = useGlobalEvents(["command.added", "command.updated", "command.deleted", "queue.cleared", "history.added"]);

  useEffect(() => {
    if (!lastGlobalEvent) {
      return;
    }

    // The lists listen to these events themselves, each at its own pace.
    if (shouldRefreshQueueStatusForGlobalEvent(lastGlobalEvent)) {
      scheduleStatusRefresh(EVENT_REFRESH_MS);
    }

    const manualImportNotice = getManualImportTerminalNotice(lastGlobalEvent);
    if (manualImportNotice) {
      void queryClient.invalidateQueries({ queryKey: ["unmapped-files"] });
      dispatchActivityRefresh();
      toastRef.current(manualImportNotice);
    }
  }, [lastGlobalEvent, queryClient, scheduleStatusRefresh]);

  useEffect(() => {
    let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    isUnmountedRef.current = false;

    const setupProgressStream = () => {
      if (isUnmountedRef.current) {
        return;
      }

      if (eventSourceRef.current) {
        isManualCloseRef.current = true;
        eventSourceRef.current.close();
      }

      isManualCloseRef.current = false;
      eventSourceRef.current = api.createDownloadProgressStream(
        (event, data) => {
          sseReconnectAttemptsRef.current = 0;

          if (event === "status") {
            applyQueueStatus(data);
            return;
          }

          if (event === "queue-status") {
            setIsPaused(Boolean(data?.isPaused));
            return;
          }

          if (event === "progress" || event === "progress-batch") {
            const batch = (Array.isArray(data) ? data : [data])
              .map((item) => buildProgressSnapshot(item, progressStateRef.current.byJobId.get(getProgressEventJobId(item))))
              .filter((item): item is DownloadProgress => item !== null);

            if (batch.length === 0) {
              return;
            }

            updateProgressState((previous) => upsertProgressSnapshots(previous, batch));
            return;
          }

          if (event === "started") {
            const snapshot = buildProgressSnapshot({
              ...data,
              state: data?.state ?? "downloading",
              progress: data?.progress ?? 0,
            }, progressStateRef.current.byJobId.get(getProgressEventJobId(data)));
            if (snapshot) {
              updateProgressState((previous) => upsertProgressSnapshots(previous, [snapshot]));
            }
            scheduleStatusRefresh(0);
            invalidateQueueQueries();
            dispatchActivityRefresh();
            return;
          }

          if (event === "completed") {
            updateProgressState((previous) => removeTrackedProgress(previous, getProgressEventJobId(data), data?.providerId));
            scheduleStatusRefresh(0);
            invalidateQueueQueries();
            if (!data?.silent) {
              toastRef.current({
                title: "Download completed",
                description: data?.title || "Track downloaded successfully",
              });
            }
            dispatchActivityRefresh();
            return;
          }

          if (event === "failed") {
            const jobId = getProgressEventJobId(data);
            const snapshot = buildProgressSnapshot({
              ...data,
              state: data?.state ?? "failed",
            }, progressStateRef.current.byJobId.get(jobId));

            if (snapshot) {
              updateProgressState((previous) => upsertProgressSnapshots(previous, [snapshot]));
            }

            scheduleStatusRefresh(0);
            invalidateQueueQueries();
            toastRef.current({
              title: "Download failed",
              description: data?.error || "An error occurred",
              variant: "destructive",
            });
            dispatchActivityRefresh();
          }
        },
        (error) => {
          if (isManualCloseRef.current || isUnmountedRef.current) {
            isManualCloseRef.current = false;
            return;
          }

          console.error("Progress stream error:", error);
          if (eventSourceRef.current) {
            eventSourceRef.current.close();
            eventSourceRef.current = null;
          }

          const delay = Math.min(1000 * (2 ** sseReconnectAttemptsRef.current), 30_000);
          sseReconnectAttemptsRef.current += 1;
          sseReconnectTimer = setTimeout(() => {
            if (!isUnmountedRef.current) {
              setupProgressStream();
            }
          }, delay);
        },
      );
    };

    const handleVisibilityChange = () => {
      if (isUnmountedRef.current || typeof document === "undefined" || document.visibilityState !== "visible") {
        return;
      }
      if (!eventSourceRef.current || eventSourceRef.current.readyState === EventSource.CLOSED) {
        if (sseReconnectTimer) {
          clearTimeout(sseReconnectTimer);
          sseReconnectTimer = null;
        }
        setupProgressStream();
        void fetchQueueStatus();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    setupProgressStream();
    void fetchQueueStatus();

    return () => {
      isUnmountedRef.current = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      if (statusRefreshTimerRef.current) clearTimeout(statusRefreshTimerRef.current);
      if (sseReconnectTimer) clearTimeout(sseReconnectTimer);
      if (eventSourceRef.current) {
        isManualCloseRef.current = true;
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [applyQueueStatus, fetchQueueStatus, invalidateQueueQueries, scheduleStatusRefresh, updateProgressState]);

  const addToQueue = useCallback(async (url: string | null | undefined, type: string, providerId?: string | null, options?: AddToQueueOptions) => {
    try {
      const response = await api.addToQueue(url, type, providerId, options?.payload);
      const payload = options?.payload ?? {};
      const payloadProviderId = typeof payload.providerId === "string" ? payload.providerId : undefined;
      const resolvedProviderId = String(payloadProviderId || providerId || "").trim();
      const normalizedType = type === "video" || type === "album" || type === "track"
        ? type
        : "track";
      const jobId = response.id;
      if (jobId && resolvedProviderId) {
        updateProgressState((previous) => upsertProgressSnapshots(previous, [{
          jobId,
          providerId: resolvedProviderId,
          type: normalizedType,
          quality: typeof payload.quality === "string" ? payload.quality : null,
          title: typeof payload.title === "string"
            ? payload.title
            : typeof payload.albumTitle === "string"
              ? payload.albumTitle
              : undefined,
          artist: typeof payload.artist === "string"
            ? payload.artist
            : typeof payload.artistName === "string"
              ? payload.artistName
              : undefined,
          cover: typeof payload.cover === "string" ? payload.cover : null,
          progress: 0,
          state: "queued",
        }]));
      }
      if (!options?.silent) {
        toastRef.current({
          title: jobId === null ? "Looking for it" : options?.successTitle ?? "Added to queue",
          description: jobId === null
            ? response.message
            : options?.successDescription ?? "Download will start automatically",
          variant: jobId === null ? "info" : "default",
        });
      }
      scheduleStatusRefresh(0);
      invalidateQueueQueries();
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error adding to queue:", error);
      toastRef.current({
        title: "Failed to add to queue",
        description: error.message,
        variant: "destructive",
      });
      throw error;
    }
  }, [invalidateQueueQueries, scheduleStatusRefresh, updateProgressState]);

  const processItem = useCallback(async (id: number) => {
    try {
      void id;
      await api.resumeQueue();
      scheduleStatusRefresh(0);
      invalidateQueueQueries();
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error processing item:", error);
      toastRef.current({
        title: "Failed to start download",
        description: error.message,
        variant: "destructive",
      });
    }
  }, [invalidateQueueQueries, scheduleStatusRefresh]);

  const retryItem = useCallback(async (id: number, source: "queue" | "history" = "queue") => {
    try {
      const response = await api.retryQueueItem(id, source);
      if (source === "queue") updateProgressState((previous) => removeTrackedProgress(previous, id));
      toastRef.current({
        title: response.action === "queue-redownload" ? "Download queued" : "Retry queued",
        description: response.message,
      });
      scheduleStatusRefresh(0);
      invalidateQueueQueries();
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error retrying item:", error);
      toastRef.current({
        title: "Failed to retry",
        description: error.message,
        variant: "destructive",
      });
    }
  }, [invalidateQueueQueries, scheduleStatusRefresh, updateProgressState]);

  const deleteItem = useCallback(async (id: number) => {
    try {
      await api.deleteQueueItem(id);
      updateProgressState((previous) => removeTrackedProgress(previous, id));
      scheduleStatusRefresh(0);
      invalidateQueueQueries();
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error deleting item:", error);
      toastRef.current({
        title: "Failed to delete item",
        description: error.message,
        variant: "destructive",
      });
    }
  }, [invalidateQueueQueries, scheduleStatusRefresh, updateProgressState]);

  const reorderItems = useCallback(async (
    params: {
      jobIds: number[];
      beforeJobId?: number;
      afterJobId?: number;
      position?: "top" | "bottom";
    },
    options?: { refresh?: boolean; dispatchActivity?: boolean },
  ) => {
    try {
      await api.reorderQueueItems(params);
      if (options?.refresh !== false) {
        scheduleStatusRefresh(0);
        invalidateQueueQueries();
      }
      if (options?.dispatchActivity !== false) {
        dispatchActivityRefresh();
      }
      return true;
    } catch (error: any) {
      console.error("Error reordering queue:", error);
      toastRef.current({
        title: "Failed to reorder queue",
        description: error.message,
        variant: "destructive",
      });
      return false;
    }
  }, [invalidateQueueQueries, scheduleStatusRefresh]);

  const clearCompleted = useCallback(async () => {
    try {
      await api.clearCompleted();
      toastRef.current({
        title: "Queue cleared",
        description: "Finished downloads removed",
      });
      scheduleStatusRefresh(0);
      invalidateQueueQueries();
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error clearing completed:", error);
      toastRef.current({
        title: "Failed to clear queue",
        description: error.message,
        variant: "destructive",
      });
    }
  }, [invalidateQueueQueries, scheduleStatusRefresh]);

  const pauseQueue = useCallback(async () => {
    try {
      await api.pauseQueue();
      setIsPaused(true);
      scheduleStatusRefresh(0);
      toastRef.current({
        title: "Queue paused",
        description: "Processing stopped",
      });
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error pausing queue:", error);
      toastRef.current({
        title: "Failed to pause queue",
        description: error.message,
        variant: "destructive",
      });
    }
  }, [scheduleStatusRefresh]);

  const resumeQueue = useCallback(async () => {
    try {
      await api.resumeQueue();
      setIsPaused(false);
      scheduleStatusRefresh(0);
      toastRef.current({
        title: "Queue resumed",
        description: "Processing started",
      });
      dispatchActivityRefresh();
    } catch (error: any) {
      console.error("Error resuming queue:", error);
      toastRef.current({
        title: "Failed to resume queue",
        description: error.message,
        variant: "destructive",
      });
    }
  }, [scheduleStatusRefresh]);

  return useMemo(() => ({
    loading,
    stats,
    isPaused,
    downloadsDisabled,
    waitMessage,
    progressByJobId: progressState.byJobId,
    progressByProviderId: progressState.byProviderId,
    getProgress: (jobId: number) => progressState.byJobId.get(jobId),
    getProgressByProviderId: (providerId: string) => progressState.byProviderId.get(String(providerId)),
    addToQueue,
    processItem,
    retryItem,
    deleteItem,
    reorderItems,
    clearCompleted,
    pauseQueue,
    resumeQueue,
    refreshQueueStatus: fetchQueueStatus,
  }), [
    addToQueue,
    clearCompleted,
    deleteItem,
    fetchQueueStatus,
    isPaused,
    downloadsDisabled,
    waitMessage,
    loading,
    pauseQueue,
    processItem,
    progressState.byJobId,
    progressState.byProviderId,
    reorderItems,
    resumeQueue,
    retryItem,
    stats,
  ]);
}

export function QueueStatusProvider({ children }: { children: React.ReactNode }) {
  const value = useQueueStatusContextValue();

  return (
    <QueueStatusContext.Provider value={value}>
      {children}
    </QueueStatusContext.Provider>
  );
}
