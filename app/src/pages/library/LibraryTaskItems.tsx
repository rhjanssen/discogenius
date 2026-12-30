import { useState } from "react";
import { Button, MenuItem } from "@fluentui/react-components";
import {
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

const ArrowSortDownLines24 = bundleIcon(ArrowSortDownLines24Filled, ArrowSortDownLines24Regular);
const ArrowSync24 = bundleIcon(ArrowSync24Filled, ArrowSync24Regular);
const FolderSearch24 = bundleIcon(FolderSearch24Filled, FolderSearch24Regular);

/** `commands` are the command types that mean the task is already waiting or running. */
const LIBRARY_TASKS = [
  {
    key: "refresh",
    label: "Refresh metadata",
    description: "Refreshes catalog metadata and streaming availability.",
    icon: <ArrowSync24 />,
    commands: ["RefreshMetadata", "RefreshArtist"],
    run: () => api.checkMonitoringNow(),
  },
  {
    key: "scan",
    label: "Scan library files",
    description: "Finds new music in your library folders. Albums it recognises get your folder names and tags; the rest is listed under Unmapped files.",
    icon: <FolderSearch24 />,
    commands: ["RescanFolders"],
    run: () => api.scanRootFolders(),
  },
  {
    key: "curate",
    label: "Curate library",
    description: "Re-evaluates monitored releases and edition choices.",
    icon: <ArrowSortDownLines24 />,
    commands: ["ApplyCuration", "CurateArtist"],
    run: () => api.queueCuration(),
  },
];

function useLibraryTasks() {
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
      toast({
        title: `${task.label} queued`,
        description: `${task.description} Follow it on the Tasks page.`,
        variant: "info",
      });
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

  return LIBRARY_TASKS.map((task) => ({
    ...task,
    disabled: starting === task.key || task.commands.some((command) => busy.has(command)),
    start: () => void start(task),
  }));
}

/** Menu items that run a pass over the whole library. */
export function LibraryTaskItems() {
  return useLibraryTasks().map((task) => (
    <MenuItem key={task.key} icon={task.icon} title={task.description} disabled={task.disabled} onClick={task.start}>
      {task.label}
    </MenuItem>
  ));
}

/** For an empty library: the music may already be in the folder. */
export function ScanLibraryButton() {
  const scan = useLibraryTasks().find((task) => task.key === "scan")!;
  return (
    <Button icon={scan.icon} title={scan.description} disabledFocusable={scan.disabled} onClick={scan.start}>
      {scan.disabled ? "Scanning" : "Scan your music folder"}
    </Button>
  );
}
