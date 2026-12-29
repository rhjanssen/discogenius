import { useState, type ReactNode } from "react";
import { Checkbox } from "@fluentui/react-components";
import {
  Delete24Filled,
  Delete24Regular,
  FolderSync24Filled,
  FolderSync24Regular,
  Tag24Filled,
  Tag24Regular,
  TagDismiss24Filled,
  TagDismiss24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import {
  RenamePreviewDialog,
  RetagPreviewDialog,
  type RenamePreviewItem,
  type RetagPreviewItem,
} from "@/components/mediafiles/FileMaintenanceDialogs";
import type { OverflowAction } from "@/components/overflow/ActionOverflowMenu";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { dispatchActivityRefresh, dispatchLibraryUpdated } from "@/utils/appEvents";

const Delete24 = bundleIcon(Delete24Filled, Delete24Regular);
const FolderSync24 = bundleIcon(FolderSync24Filled, FolderSync24Regular);
const Tag24 = bundleIcon(Tag24Filled, Tag24Regular);
const TagDismiss24 = bundleIcon(TagDismiss24Filled, TagDismiss24Regular);

type FileActionTarget =
  | { kind: "artist"; id: string | undefined; name: string | undefined; inLibrary: boolean }
  | { kind: "album"; id: string | undefined; name: string | undefined; editionId?: number };

type OpenDialog = "rename" | "retag" | "strip" | "delete" | "remove";

/** Rename, write tags, strip tags and delete for the files of one artist or album: the More items and their dialogs. */
export function useFileActions(target: FileActionTarget, onDeleted: () => unknown): {
  actions: OverflowAction[];
  dialogs: ReactNode;
} {
  const { toast } = useToast();
  const [openDialog, setOpenDialog] = useState<OpenDialog | null>(null);
  const [busy, setBusy] = useState<OpenDialog | null>(null);
  const [renameItems, setRenameItems] = useState<RenamePreviewItem[]>([]);
  const [retagItems, setRetagItems] = useState<RetagPreviewItem[]>([]);
  const [unmonitor, setUnmonitor] = useState(false);
  const [removeFiles, setRemoveFiles] = useState(false);

  const { kind, id, name } = target;
  const owner = target.kind === "artist" ? { artistId: id } : { albumId: id };
  const scope = target.kind === "artist" ? owner : { ...owner, editionId: target.editionId };
  const Kind = kind === "artist" ? "Artist" : "Album";

  const run = async (dialog: OpenDialog, failure: string, work: () => Promise<void>) => {
    if (!id) return;
    setBusy(dialog);
    try {
      await work();
    } catch (error) {
      toast({
        title: failure,
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  const queued = (title: string, result: unknown) => {
    toast({ title, description: (result as { message?: string } | undefined)?.message });
    setOpenDialog(null);
    dispatchActivityRefresh();
  };

  const previewRename = () => run("rename", "Rename preview failed", async () => {
    const response = await api.getLibraryRenamePreview(scope) as { items: RenamePreviewItem[] };
    setRenameItems(response.items);
    setOpenDialog("rename");
  });

  const previewRetag = () => run("retag", "Tag preview failed", async () => {
    const response = await api.getRetagPreview(scope) as { items: RetagPreviewItem[] };
    setRetagItems(response.items);
    setOpenDialog("retag");
  });

  const applyRename = (ids: number[]) => run("rename", "Failed to queue rename", async () => {
    queued("Rename queued", await api.applyLibraryRenames(ids.length > 0 ? { ids } : { applyAll: true, ...scope }));
    dispatchLibraryUpdated();
  });

  const applyRetag = (ids: number[]) => run("retag", "Failed to queue tag writing", async () => {
    queued("Tag writing queued", await api.applyRetags(ids.length > 0 ? { ids } : { applyAll: true, ...scope }));
    dispatchLibraryUpdated();
  });

  const stripTags = () => run("strip", "Failed to queue strip tags", async () => {
    queued("Strip tags queued", await api.stripTags({ applyAll: true, ...owner }));
  });

  const closeDelete = () => {
    setOpenDialog(null);
    setUnmonitor(false);
  };

  const deleteFiles = () => run("delete", `Failed to delete ${kind} files`, async () => {
    const remove = kind === "artist" ? api.deleteArtistFiles.bind(api) : api.deleteAlbumFiles.bind(api);
    const result = await remove(id!, { unmonitor, allLibraries: true }) as { deleted?: number; unmonitored?: unknown } | undefined;
    toast({
      title: `${Kind} files deleted`,
      description: `Removed ${result?.deleted ?? 0} file(s)${result?.unmonitored ? ` and unmonitored the ${kind}` : ""}.`,
    });
    closeDelete();
    await onDeleted();
    dispatchLibraryUpdated();
    dispatchActivityRefresh();
  });

  const removeArtist = () => run("remove", "Failed to remove the artist", async () => {
    await api.removeArtist(id!, { deleteFiles: removeFiles });
    toast({ title: "Removed from the library", description: name });
    setOpenDialog(null);
    await onDeleted();
    dispatchLibraryUpdated();
    dispatchActivityRefresh();
  });

  const setOpen = (dialog: OpenDialog) => (open: boolean) => setOpenDialog(open ? dialog : null);

  return {
    actions: [
      { key: "rename-files", label: busy === "rename" ? "Loading rename..." : "Rename files...", icon: <FolderSync24 />, disabled: busy !== null, onClick: previewRename },
      { key: "retag-files", label: busy === "retag" ? "Loading tags..." : "Write tags...", icon: <Tag24 />, disabled: busy !== null, onClick: previewRetag },
      { key: "strip-tags", label: "Strip tags...", icon: <TagDismiss24 />, disabled: busy !== null, onClick: () => setOpenDialog("strip") },
      { key: "delete-files", label: "Delete files...", icon: <Delete24 />, disabled: busy !== null, onClick: () => setOpenDialog("delete") },
      ...(target.kind === "artist" && target.inLibrary
        ? [{ key: "remove-artist", label: "Remove from library...", icon: <Delete24 />, disabled: busy !== null, onClick: () => { setRemoveFiles(false); setOpenDialog("remove"); } }]
        : []),
    ],
    dialogs: (
      <>
        <RenamePreviewDialog
          open={openDialog === "rename"}
          items={renameItems}
          applying={busy === "rename"}
          title={`Preview ${Kind} Rename`}
          onOpenChange={setOpen("rename")}
          onApply={applyRename}
        />
        <RetagPreviewDialog
          open={openDialog === "retag"}
          items={retagItems}
          applying={busy === "retag"}
          title={`Write ${Kind} Tags`}
          onOpenChange={setOpen("retag")}
          onApply={applyRetag}
        />
        <ConfirmDialog
          open={openDialog === "strip"}
          title="Strip tags"
          confirm={{ children: busy === "strip" ? "Queueing…" : "Strip tags" }}
          busy={busy === "strip"}
          onCancel={() => setOpenDialog(null)}
          onConfirm={() => void stripTags()}
        >
          Remove embedded metadata tags from imported audio files for <strong>{name || `this ${kind}`}</strong>.
          Files stay on disk; catalog data is unchanged. Use Write tags afterward if you want Discogenius
          metadata rewritten.
        </ConfirmDialog>
        <ConfirmDialog
          open={openDialog === "delete"}
          title={`Delete ${kind} files`}
          confirm={{ children: busy === "delete" ? "Deleting…" : "Delete files" }}
          busy={busy === "delete"}
          onCancel={closeDelete}
          onConfirm={() => void deleteFiles()}
        >
          Delete all imported library files for <strong>{name || `this ${kind}`}</strong> from disk
          and remove them from Discogenius tracking. Catalog metadata is kept.
          <div>
            <Checkbox
              checked={unmonitor}
              onChange={(_, data) => setUnmonitor(Boolean(data.checked))}
              label={`Also unmonitor this ${kind}`}
            />
          </div>
        </ConfirmDialog>
        <ConfirmDialog
          open={openDialog === "remove"}
          title="Remove from library"
          confirm={{ children: busy === "remove" ? "Removing…" : "Remove" }}
          busy={busy === "remove"}
          onCancel={() => setOpenDialog(null)}
          onConfirm={() => void removeArtist()}
        >
          <strong>{name || "This artist"}</strong> leaves the library, with every album and video
          that is only here because of them. Files that stay on disk show up as unmapped files.
          <div>
            <Checkbox
              checked={removeFiles}
              onChange={(_, data) => setRemoveFiles(Boolean(data.checked))}
              label="Also delete their files"
            />
          </div>
        </ConfirmDialog>
      </>
    ),
  };
}
