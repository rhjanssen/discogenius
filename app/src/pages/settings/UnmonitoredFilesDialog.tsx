import {
    Button,
    Dialog,
    DialogActions,
    DialogBody,
    DialogContent,
    DialogSurface,
    DialogTitle,
    Spinner,
    Text,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { ErrorState } from "@/components/ui/ContentState";
import { api } from "@/services/api";
import { formatFileSize } from "@/utils/format";

const useStyles = makeStyles({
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

const count = (value: number, noun: string) => `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
const retentionText = (days: number, subject: string) => (
    days > 0
        ? `${subject} stay in the recycle folder for ${count(days, "day")}.`
        : `${subject} are permanently deleted at once and can't be brought back.`
);

/** What "Remove unmonitored files" deletes, before it does. With `onTurnOn` it also asks to switch that on. */
export function UnmonitoredFilesDialog({ open, keepDays, onClose, onTurnOn }: {
    open: boolean;
    keepDays: number;
    onClose: () => void;
    onTurnOn?: () => void;
}) {
    const styles = useStyles();
    const { data, error, refetch } = useQuery({
        queryKey: ["unmonitored-files"],
        queryFn: () => api.getUnmonitoredFilesPreview(),
        enabled: open,
        gcTime: 0,
        retry: false,
    });
    return (
        <Dialog open={open} onOpenChange={(_, state) => { if (!state.open) onClose(); }}>
            <DialogSurface>
                <DialogBody>
                    <DialogTitle>Unmonitored files</DialogTitle>
                    <DialogContent className={styles.content}>
                        {error ? (
                            <ErrorState title="Couldn't look up the files" error={error} actions={<Button onClick={() => void refetch()}>Retry</Button>} />
                        ) : !data ? (
                            <Spinner label="Looking through your library. This can take a few minutes." />
                        ) : (
                            <>
                                <Text>
                                    {data.files === 0
                                        ? "Nothing would be removed now."
                                        : `${count(data.files, "file")} in ${count(data.folderCount, "folder")} would be removed with their covers and lyrics, ${formatFileSize(data.bytes)} in total. ${retentionText(keepDays, "They")}`}
                                    {data.files === 0 && onTurnOn ? ` ${retentionText(keepDays, "Files removed later")}` : null}
                                    {data.movedFiles > 0 ? ` ${count(data.movedFiles, "file")} would move to an album that misses that song.` : null}
                                </Text>
                                {data.folders.length > 0 ? (
                                    <ul className={styles.list} aria-label="Folders">
                                        {data.folders.map((folder) => (
                                            <li key={folder.path} className={styles.item}>
                                                <Text>{folder.path}</Text>
                                                <Text size={200} className={styles.muted}>{count(folder.files, "file")}, {formatFileSize(folder.bytes)}</Text>
                                            </li>
                                        ))}
                                        {data.folderCount > data.folders.length ? (
                                            <li><Text className={styles.muted}>And {count(data.folderCount - data.folders.length, "more folder")}.</Text></li>
                                        ) : null}
                                    </ul>
                                ) : null}
                            </>
                        )}
                    </DialogContent>
                    <DialogActions>
                        <Button onClick={onClose}>{onTurnOn ? "Cancel" : "Close"}</Button>
                        {onTurnOn ? (
                            <Button appearance="primary" disabledFocusable={!data} onClick={() => { onTurnOn(); onClose(); }}>
                                Turn on
                            </Button>
                        ) : null}
                    </DialogActions>
                </DialogBody>
            </DialogSurface>
        </Dialog>
    );
}
