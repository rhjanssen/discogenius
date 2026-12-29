import {
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogBody,
    DialogContent,
    DialogSurface,
    DialogTitle,
    MessageBar,
    MessageBarBody,
    Spinner,
    Text,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { dispatchActivityRefresh } from "@/utils/appEvents";

const useStyles = makeStyles({
    surface: {
        width: `calc(100vw - 2 * ${tokens.spacingHorizontalL})`,
        maxWidth: "600px",
    },
    content: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalM },
    list: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalS,
        maxHeight: "50vh",
        overflowY: "auto",
        margin: 0,
        padding: 0,
        listStyleType: "none",
    },
    item: { display: "flex", flexDirection: "column", overflowWrap: "anywhere" },
    muted: { color: tokens.colorNeutralForeground2 },
});

const REASONS: Record<string, string> = {
    unowned: "No library item uses this file",
    unresolved_sidecar: "Artwork, lyrics or NFO without a matching album or track",
    review_sidecar: "Kept: belongs to a file under Unmapped files",
    now_owned_or_reviewed: "Kept: in use since the scan",
    file_changed: "Kept: changed since the scan",
    file_unavailable: "Kept: can't be read",
    outside_current_roots: "Kept: outside the current library folders",
    already_removed: "Already removed",
};

export const StrayFilesDialog = ({ open, onClose }: { open: boolean; onClose: () => void }) => {
    const styles = useStyles();
    const { toast } = useToast();
    const [pruneEmptyFolders, setPruneEmptyFolders] = useState(true);
    const [confirmOpen, setConfirmOpen] = useState(false);
    const preview = useInfiniteQuery({
        queryKey: ["stray-files"],
        enabled: open,
        gcTime: 0,
        retry: false,
        initialPageParam: undefined as { inventoryCommandId: number; afterPath: string } | undefined,
        queryFn: async ({ pageParam }) => {
            const inventoryCommandId = pageParam?.inventoryCommandId ?? (await api.getLatestStrayFileScan()).inventoryCommandId;
            return api.getStrayFiles(inventoryCommandId, pageParam?.afterPath);
        },
        getNextPageParam: (page) => page.nextCursor
            ? { inventoryCommandId: page.inventoryCommandId, afterPath: page.nextCursor }
            : undefined,
    });
    const entries = preview.data?.pages.flatMap((page) => page.entries) ?? [];
    const removable = entries.some((entry) => entry.eligible);
    const remove = useMutation({
        mutationFn: () => api.removeStrayFiles(preview.data!.pages[0].inventoryCommandId, pruneEmptyFolders),
        onSuccess: () => {
            setConfirmOpen(false);
            toast({ title: "Stray file removal queued", description: "Follow it under Activity." });
            dispatchActivityRefresh();
            onClose();
        },
        onError: () => {
            setConfirmOpen(false);
        },
    });
    const handleClose = () => {
        if (remove.isPending) return;
        setConfirmOpen(false);
        onClose();
    };
    const error = remove.error ?? preview.error;

    return (
        <Dialog open={open} onOpenChange={(_, data) => { if (!data.open) handleClose(); }}>
            <DialogSurface className={styles.surface}>
                <DialogBody>
                    <DialogTitle>Stray files</DialogTitle>
                    <DialogContent className={styles.content}>
                        <Text className={styles.muted}>
                            Files the last full folder scan found that no library item uses. Music and videos are never
                            removed here; those wait for you under Unmapped files.
                        </Text>
                        {error ? (
                            <MessageBar intent="error">
                                <MessageBarBody>{error instanceof Error ? error.message : "Could not load stray files."}</MessageBarBody>
                            </MessageBar>
                        ) : null}
                        {preview.isLoading ? <Spinner label="Loading stray files" /> : null}
                        {preview.isSuccess && entries.length === 0 ? <Text>No stray files found.</Text> : null}
                        {entries.length > 0 ? (
                            <ul className={styles.list}>
                                {entries.map((entry) => (
                                    <li key={entry.path} className={styles.item}>
                                        <Text>{entry.path}</Text>
                                        <Text size={200} className={styles.muted}>{REASONS[entry.reason] ?? entry.reason}</Text>
                                    </li>
                                ))}
                            </ul>
                        ) : null}
                        {preview.hasNextPage ? (
                            <Button onClick={() => void preview.fetchNextPage()} disabled={preview.isFetchingNextPage}>
                                Show more
                            </Button>
                        ) : null}
                        {removable ? (
                            <Checkbox
                                label="Also remove folders that end up empty"
                                checked={pruneEmptyFolders}
                                onChange={(_, data) => setPruneEmptyFolders(data.checked === true)}
                            />
                        ) : null}
                    </DialogContent>
                    <DialogActions>
                        <Button appearance="secondary" onClick={handleClose}>Close</Button>
                        <Button
                            appearance="primary"
                            disabled={!(removable || preview.hasNextPage) || remove.isPending}
                            onClick={() => setConfirmOpen(true)}
                        >
                            Remove all stray files
                        </Button>
                    </DialogActions>
                    <ConfirmDialog
                        open={open && confirmOpen}
                        busy={remove.isPending}
                        title="Remove all stray files?"
                        confirm={{ children: remove.isPending ? "Queueing…" : "Delete permanently" }}
                        onCancel={() => setConfirmOpen(false)}
                        onConfirm={() => remove.mutate()}
                    >
                        <div className={styles.content}>
                            <Text>
                                Eligible stray files from this scan will be permanently deleted from disk.
                                {pruneEmptyFolders ? " Folders that end up empty will also be removed." : ""}
                            </Text>
                            {preview.hasNextPage ? (
                                <Text>
                                    More than {entries.length} {entries.length === 1 ? "file" : "files"} matched this scan.
                                    All eligible files from the scan will be removed, not only the ones currently shown.
                                </Text>
                            ) : null}
                        </div>
                    </ConfirmDialog>
                </DialogBody>
            </DialogSurface>
        </Dialog>
    );
};
