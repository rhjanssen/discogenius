import { useCallback, useState } from "react";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { dispatchActivityRefresh, dispatchLibraryUpdated } from "@/utils/appEvents";

export interface AlbumDownloadOptions {
  slot?: "stereo" | "spatial";
  /** What exactly is downloaded, when it is more than the album's one edition. */
  scope?: string;
}

export function useAlbumDownload() {
  const { toast } = useToast();
  const [downloadingAlbums, setDownloadingAlbums] = useState<Set<string>>(new Set());

  const downloadAlbum = useCallback(async (
    albumId: string,
    title: string,
    { slot, scope }: AlbumDownloadOptions = {},
  ) => {
    setDownloadingAlbums((previous) => new Set(previous).add(albumId));
    try {
      const { commandIds } = await api.addAlbum(albumId, slot ? { slot } : undefined);
      toast(commandIds.length > 0 ? {
        title: "Album added to queue",
        description: `${title}${scope ?? ""} will be downloaded shortly`,
      } : {
        title: "Looking for this album",
        description: `${title} is monitored and downloads as soon as one of your services has it`,
        variant: "info",
      });
      dispatchLibraryUpdated();
      dispatchActivityRefresh();
    } catch (error) {
      toast({
        title: "Failed to add to queue",
        description: error instanceof Error ? error.message : "Please try again",
        variant: "destructive",
      });
    } finally {
      setDownloadingAlbums((previous) => {
        const next = new Set(previous);
        next.delete(albumId);
        return next;
      });
    }
  }, [toast]);

  return { downloadingAlbums, downloadAlbum };
}
