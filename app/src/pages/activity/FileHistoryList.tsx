import { useRef } from "react";
import { Button, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { History24Regular } from "@fluentui/react-icons";
import type { FileHistoryEvent, FileHistoryItemContract } from "@contracts/history";
import { DataGrid, useDataGridCellStyles, type DataGridColumn } from "@/components/DataGrid";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { DataGridSkeleton } from "@/components/ui/LoadingSkeletons";
import { QualityBadge } from "@/components/ui/QualityBadge";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { ignoreProgressTickEvents, useInfiniteFeed } from "@/hooks/useInfiniteFeed";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { api } from "@/services/api";
import { formatRelativeTime } from "./activityUtils";

const useStyles = makeStyles({
    path: { overflowWrap: "anywhere" },
    muted: { color: tokens.colorNeutralForeground2 },
});

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

function describeEvent(item: FileHistoryItemContract): string {
    if (item.event === "imported") return "Added";
    if (item.event === "renamed") return "Renamed";
    if (item.replacementPath) return "Replaced";
    return item.wasMissing ? "No longer on disk" : "Deleted";
}

function describeOrigin(item: FileHistoryItemContract): string | null {
    if (item.previousPath) return `Was ${item.previousPath}`;
    return item.replacementPath ? `By ${item.replacementPath}` : null;
}

/** What happened to the files in the library, newest first. */
export function FileHistoryList({ events }: { events: FileHistoryEvent[] }) {
    const styles = useStyles();
    const dgCell = useDataGridCellStyles();
    const sentinelRef = useRef<HTMLDivElement | null>(null);
    const feed = useInfiniteFeed<FileHistoryItemContract>({
        queryKey: ["fileHistory", [...events].sort()],
        pageSize: 50,
        refreshErrorFallbackMessage: "The file history could not be loaded.",
        fetchPage: async ({ limit, offset, timeoutMs }) => ({
            ...await api.getFileHistory({ limit, offset, timeoutMs, events }),
            offset,
        }),
        getItemId: (item) => item.id,
        globalEventFilter: ignoreProgressTickEvents,
    });
    useInfiniteScroll({
        sentinelRef,
        hasMore: Boolean(feed.hasNextPage),
        isLoading: feed.isFetchingNextPage,
        onLoadMore: async () => { await feed.fetchNextPage(); },
    });
    const showSkeleton = useDelayedVisible(feed.isInitialLoading);

    const columns: DataGridColumn<FileHistoryItemContract>[] = [
        {
            key: "event",
            header: "Event",
            width: "140px",
            hideBelowWidth: 768,
            render: (item) => <Text size={200}>{describeEvent(item)}</Text>,
        },
        {
            key: "file",
            header: "File",
            width: "minmax(0, 1fr)",
            wrap: true,
            render: (item) => {
                const origin = describeOrigin(item);
                return (
                    <div className={dgCell.nameStack}>
                        <span className={dgCell.nameCell}>{item.title ?? (item.path ? fileName(item.path) : "Unknown file")}</span>
                        <div className={dgCell.mobileMetaLine}>
                            <span className={dgCell.mobileMetaText}>{describeEvent(item)}</span>
                        </div>
                        {item.path ? <Text size={200} className={mergeClasses(styles.path, styles.muted)}>{item.path}</Text> : null}
                        {origin ? <Text size={200} className={mergeClasses(styles.path, styles.muted)}>{origin}</Text> : null}
                    </div>
                );
            },
        },
        {
            key: "quality",
            header: "Quality",
            width: "120px",
            hideBelowWidth: 1024,
            render: (item) => item.quality ? <QualityBadge quality={item.quality} size="small" /> : null,
        },
        {
            key: "date",
            header: "When",
            width: "90px",
            align: "right",
            render: (item) => <Text size={200}>{formatRelativeTime(item.date)}</Text>,
        },
    ];

    if (feed.isInitialLoading) return showSkeleton ? <DataGridSkeleton /> : null;
    if (feed.hasRefreshError && feed.items.length === 0) {
        return (
            <ErrorState
                title="File history unavailable"
                description={feed.refreshErrorMessage ?? undefined}
                actions={<Button onClick={() => void feed.refetch()}>Retry</Button>}
            />
        );
    }
    return (
        <>
            <DataGrid
                ariaLabel="File history"
                columns={columns}
                items={feed.items}
                getRowKey={(item) => item.id}
                virtualized
                emptyContent={(
                    <EmptyState
                        title={events.length > 0 ? "No matching history" : "No files have changed yet"}
                        description={events.length > 0 ? "Try clearing the event filter." : undefined}
                        icon={<History24Regular />}
                    />
                )}
            />
            <div ref={sentinelRef} aria-hidden="true" />
        </>
    );
}
