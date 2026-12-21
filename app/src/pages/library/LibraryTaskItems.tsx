import { useState } from "react";
import { MenuItem } from "@fluentui/react-components";
import {
  ArrowDownload24Filled,
  ArrowDownload24Regular,
  ArrowSortDownLines24Filled,
  ArrowSortDownLines24Regular,
  ArrowSync24Filled,
  ArrowSync24Regular,
  FolderSearch24Filled,
  FolderSearch24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import { useStatusOverview } from "@/hooks/useStatusOverview";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { dispatchActivityRefresh } from "@/utils/appEvents";

const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);
const ArrowSortDownLines24 = bundleIcon(ArrowSortDownLines24Filled, ArrowSortDownLines24Regular);
const ArrowSync24 = bundleIcon(ArrowSync24Filled, ArrowSync24Regular);
const FolderSearch24 = bundleIcon(FolderSearch24Filled, FolderSearch24Regular);

/** `commands` are the command types that mean the task is already waiting or running. */
const LIBRARY_TASKS = [
  {
    key: "refresh",
    label: "Refresh metadata",
    icon: <ArrowSync24 />,
    commands: ["RefreshMetadata", "RefreshArtist"],
    run: () => api.checkMonitoringNow(),
  },
  {
    key: "scan",
    label: "Scan library files",
    icon: <FolderSearch24 />,
    commands: ["RescanFolders"],
    run: () => api.scanRootFolders(),
  },
  {
    key: "curate",
    label: "Curate library",
    icon: <ArrowSortDownLines24 />,
    commands: ["ApplyCuration", "CurateArtist"],
    run: () => api.queueCuration(),
  },
  {
    key: "download-missing",
    label: "Download missing",
    icon: <ArrowDownload24 />,
    commands: ["DownloadMissing"],
    run: () => api.runSystemTask("download-missing"),
  },
];

/** Menu items that run a pass over the whole library. */
export function LibraryTaskItems() {
  const { toast } = useToast();
  const { taskQueueStats } = useStatusOverview();
  const [starting, setStarting] = useState<string | null>(null);
  const busy = new Set(taskQueueStats
    .filter((stat) => stat.count > 0 && (stat.status === "queued" || stat.status === "started"))
    .map((stat) => stat.type));

  const start = async (task: (typeof LIBRARY_TASKS)[number]) => {
    setStarting(task.key);
    try {
      await task.run();
      toast({ title: `${task.label} queued`, description: "Follow it on the Tasks page." });
      dispatchActivityRefresh();
    } catch (error) {
      toast({
        title: `${task.label} could not start`,
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setStarting(null);
    }
  };

  return LIBRARY_TASKS.map((task) => (
    <MenuItem
      key={task.key}
      icon={task.icon}
      disabled={starting === task.key || task.commands.some((command) => busy.has(command))}
      onClick={() => void start(task)}
    >
      {task.label}
    </MenuItem>
  ));
}
