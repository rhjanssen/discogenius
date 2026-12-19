import { createContext } from "react";
import type { DownloadProgress, QueueStatsSummary } from "@/queue/queueProgress";

export type AddToQueueOptions = {
  successTitle?: string;
  successDescription?: string;
  silent?: boolean;
  payload?: Record<string, unknown>;
};

export type QueueStatusContextType = {
  loading: boolean;
  stats: QueueStatsSummary;
  isPaused: boolean;
  downloadsDisabled: boolean;
  recoveryMessage?: string;
  progressByJobId: Map<number, DownloadProgress>;
  progressByProviderId: Map<string, DownloadProgress>;
  getProgress: (jobId: number) => DownloadProgress | undefined;
  getProgressByProviderId: (providerId: string) => DownloadProgress | undefined;
  addToQueue: (url: string | null | undefined, type: string, providerId?: string | null, options?: AddToQueueOptions) => Promise<void>;
  processItem: (id: number) => Promise<void>;
  retryItem: (id: number, source?: "queue" | "history") => Promise<void>;
  deleteItem: (id: number) => Promise<void>;
  reorderItems: (
    params: {
      jobIds: number[];
      beforeJobId?: number;
      afterJobId?: number;
      position?: "top" | "bottom";
    },
    options?: { refresh?: boolean; dispatchActivity?: boolean },
  ) => Promise<boolean>;
  clearCompleted: () => Promise<void>;
  pauseQueue: () => Promise<void>;
  resumeQueue: () => Promise<void>;
  refreshQueueStatus: () => Promise<void>;
};

export const QueueStatusContext = createContext<QueueStatusContextType | undefined>(undefined);
