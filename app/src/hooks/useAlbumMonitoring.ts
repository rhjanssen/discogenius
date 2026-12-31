import { useCallback } from "react";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { dispatchLibraryUpdated, dispatchMonitorStateChanged } from "@/utils/appEvents";

export function describeRemovedFiles({ removedFiles = 0, recycleBinDays = 0 }: { removedFiles?: number; recycleBinDays?: number } = {}): string | undefined {
  if (!removedFiles) return undefined;
  const files = removedFiles === 1 ? "1 file" : `${removedFiles} files`;
  return recycleBinDays
    ? `${files} moved to the recycle bin, kept for ${recycleBinDays === 1 ? "1 day" : `${recycleBinDays} days`}.`
    : `${files} deleted.`;
}

/** Monitors or unmonitors one album, tells the rest of the app, and says when that removed files. */
export function useAlbumMonitoring() {
  const { toast } = useToast();
  return useCallback(async (albumId: string, monitored: boolean): Promise<boolean> => {
    try {
      const removed = describeRemovedFiles(await api.setAlbumMonitored(albumId, monitored));
      dispatchMonitorStateChanged({ type: "album", providerId: albumId, monitored });
      dispatchLibraryUpdated();
      if (removed) toast({ title: "Album unmonitored", description: removed });
      return true;
    } catch (error) {
      toast({
        title: monitored ? "Could not monitor this album" : "Could not unmonitor this album",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
      return false;
    }
  }, [toast]);
}
