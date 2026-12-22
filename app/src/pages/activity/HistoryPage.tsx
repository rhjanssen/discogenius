import { useBreakpoint } from "@/hooks/useBreakpoint";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useQueueHistoryFeed } from "@/hooks/useQueueHistoryFeed";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import { QueueListSkeleton } from "@/components/ui/LoadingSkeletons";
import { PageHeader } from "@/components/ui/PageHeader";
import { CoverThumb } from "@/components/ui/CoverThumb";
import { Fragment, useRef, useState } from "react";
import {
    Button,
    Menu,
    MenuDivider,
    MenuGroup,
    MenuGroupHeader,
    MenuItemCheckbox,
    MenuList,
    MenuPopover,
    MenuTrigger,
    Tab,
    TabList,
    mergeClasses,
    Text,
    tokens,
    makeStyles,
} from "@fluentui/react-components";
import {
    ArrowClockwise24Regular,
    MusicNote224Regular,
    Video24Regular,
    ArrowClockwise24Filled,
    MusicNote224Filled,
    Video24Filled,
    Filter24Regular,
    Filter24Filled,
    History24Regular,
    History24Filled,
    bundleIcon,
} from "@fluentui/react-icons";
import { Link, useSearchParams } from "react-router-dom";
import type { FileHistoryEvent } from "@contracts/history";
import type { QueueItemContract as QueueItem } from "@contracts/status";
import { MediaTypeBadge } from "@/components/ui/MediaTypeBadge";
import { QueuedStatusIcon, SemanticStatusIcon } from "@/components/ui/SemanticStatusIcon";
import { QualityBadge } from "@/components/ui/QualityBadge";
import { ProviderQualityRow } from "@/components/ui/ProviderQualityPill";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { FailureNotice } from "@/components/ui/FailureNotice";
import { mediaCoverProxySrc, mediaCoverSrc } from "@/utils/artwork";
import { queueProviderOffers } from "@/utils/queueProviderOffers";
import { useActivityStyles } from "./activityStyles";
import { FileHistoryList } from "./FileHistoryList";
import { formatRelativeTime } from "./activityUtils";
import {
    QUEUE_HISTORY_MEDIA_KIND_OPTIONS,
    QUEUE_HISTORY_OUTCOME_OPTIONS,
    defaultQueueHistoryFilters,
    hasActiveQueueHistoryFilters,
    type QueueHistoryFilters,
} from "./queueHistoryFilters";
import { getQueueItemNavPath } from "./queueNavigation";

const ArrowClockwise24 = bundleIcon(ArrowClockwise24Filled, ArrowClockwise24Regular);
const MusicNote224 = bundleIcon(MusicNote224Filled, MusicNote224Regular);
const Video24 = bundleIcon(Video24Filled, Video24Regular);
const History24 = bundleIcon(History24Filled, History24Regular);
const Filter24 = bundleIcon(Filter24Filled, Filter24Regular);

const useFilterStyles = makeStyles({
    activeTriggerButton: {
        color: tokens.colorBrandForeground1,
    },
});

type QueueHistoryMediaBadge = {
    kind: "album" | "track" | "video";
    label?: string;
};

type QueueHistoryRowModel = {
    title: string;
    subtitle: string | null;
    coverUrl: string | null;
    isVideo: boolean;
    mediaBadge: QueueHistoryMediaBadge | null;
    navPath: string | null;
    quality: string | null;
    timeLabel: string;
    error: string | null;
};

function getQueueHistoryNavPath(item: QueueItem): string | null {
    return getQueueItemNavPath(item);
}

function getQueueHistoryMediaBadge(item: QueueItem): QueueHistoryMediaBadge | null {
    switch (item.type) {
        case "album":
            return { kind: "album" };
        case "video":
            return { kind: "video" };
        case "track":
            return { kind: "track" };
        default:
            return null;
    }
}

function mapQueueHistoryItemToRow(item: QueueItem): QueueHistoryRowModel {
    const mediaBadge = getQueueHistoryMediaBadge(item);
    const title = item.title || item.album_title || "Unknown item";
    const subtitle = item.artist || null;
    const isVideo = mediaBadge?.kind === "video";
    const coverUrl = isVideo ? mediaCoverProxySrc(item) : mediaCoverSrc(item);
    const navPath = getQueueHistoryNavPath(item);
    const timeSource = item.completed_at || item.updated_at || item.started_at || item.created_at;

    return {
        title,
        subtitle,
        coverUrl,
        isVideo,
        mediaBadge,
        navPath,
        quality: item.quality ?? null,
        timeLabel: formatRelativeTime(timeSource),
        error: item.error ?? null,
    };
}

function renderHistoryStatusIndicator(
    status?: string,
    error?: string | null,
    outcome?: string | null,
    warningMessage?: string | null,
) {
    if (error || status === "failed") {
        return <SemanticStatusIcon status="error" size={24} title="Failed" />;
    }

    if (status === "completed" && outcome === "completedWithWarning") {
        return (
            <SemanticStatusIcon
                status="warning"
                size={24}
                title={warningMessage || "Completed with warning"}
            />
        );
    }

    if (status === "completed") {
        return <SemanticStatusIcon status="success" size={24} title="Completed" />;
    }

    return <QueuedStatusIcon size={24} aria-label="Waiting" />;
}

type FilterGroup = { name: string; label: string; options: ReadonlyArray<{ value: string; label: string }>; checked: string[] };

function HistoryFilterMenu({ groups, onChange }: { groups: FilterGroup[]; onChange: (name: string, checked: string[]) => void }) {
    const styles = useFilterStyles();
    const activeCount = groups.reduce((count, group) => count + group.checked.length, 0);

    return (
        <Menu
            checkedValues={Object.fromEntries(groups.map((group) => [group.name, group.checked]))}
            onCheckedValueChange={(_event, data) => onChange(data.name, data.checkedItems)}
        >
            <MenuTrigger disableButtonEnhancement>
                <Button
                    className={activeCount > 0 ? styles.activeTriggerButton : undefined}
                    appearance="subtle"
                    icon={<Filter24 />}
                    aria-label={`Filter history${activeCount > 0 ? ` (${activeCount})` : ""}`}
                >
                    {activeCount > 0 ? `Filter (${activeCount})` : "Filter"}
                </Button>
            </MenuTrigger>
            <MenuPopover>
                <MenuList>
                    {groups.map((group, index) => (
                        <Fragment key={group.name}>
                            {index > 0 ? <MenuDivider /> : null}
                            <MenuGroup>
                                <MenuGroupHeader>{group.label}</MenuGroupHeader>
                                {group.options.map((option) => (
                                    <MenuItemCheckbox key={option.value} name={group.name} value={option.value}>
                                        {option.label}
                                    </MenuItemCheckbox>
                                ))}
                            </MenuGroup>
                        </Fragment>
                    ))}
                </MenuList>
            </MenuPopover>
        </Menu>
    );
}

const FILE_EVENT_OPTIONS: ReadonlyArray<{ value: FileHistoryEvent; label: string }> = [
    { value: "imported", label: "Added" },
    { value: "renamed", label: "Renamed" },
    { value: "deleted", label: "Deleted or replaced" },
];

/** What was downloaded, and what happened to the files. */
export default function HistoryPage() {
    const styles = useActivityStyles();
    const [searchParams, setSearchParams] = useSearchParams();
    const view = searchParams.get("view") === "files" ? "files" : "downloads";
    const [filters, setFilters] = useState<QueueHistoryFilters>(defaultQueueHistoryFilters);
    const [fileEvents, setFileEvents] = useState<FileHistoryEvent[]>([]);

    return (
        <div className={styles.page}>
            <PageHeader
                title="History"
                actions={view === "files" ? (
                    <HistoryFilterMenu
                        groups={[{ name: "event", label: "Event", options: FILE_EVENT_OPTIONS, checked: fileEvents }]}
                        onChange={(_name, checked) => setFileEvents(checked as FileHistoryEvent[])}
                    />
                ) : (
                    <HistoryFilterMenu
                        groups={[
                            { name: "outcomes", label: "Outcome", options: QUEUE_HISTORY_OUTCOME_OPTIONS, checked: filters.outcomes },
                            { name: "mediaKinds", label: "Library", options: QUEUE_HISTORY_MEDIA_KIND_OPTIONS, checked: filters.mediaKinds },
                        ]}
                        onChange={(name, checked) => setFilters((current) => ({ ...current, [name]: checked }))}
                    />
                )}
            />
            <TabList
                aria-label="History"
                selectedValue={view}
                onTabSelect={(_event, data) => setSearchParams(data.value === "files" ? { view: "files" } : {}, { replace: true })}
            >
                <Tab value="downloads">Downloads</Tab>
                <Tab value="files">Files</Tab>
            </TabList>
            {view === "files" ? <FileHistoryList events={fileEvents} /> : <DownloadHistoryList filters={filters} />}
        </div>
    );
}

/** Finished downloads and imports, newest first. */
function DownloadHistoryList({ filters }: { filters: QueueHistoryFilters }) {
    const { retryItem } = useQueueStatus();
    const {
        queueHistoryItems: items,
        hasMoreQueueHistory: hasMore,
        isLoadingMoreQueueHistory: isLoadingMore,
        loadMoreQueueHistory: loadMore,
        isQueueHistoryInitialLoading,
        hasQueueHistoryRefreshError,
        queueHistoryRefreshErrorMessage,
        refetch,
    } = useQueueHistoryFeed({ filters });
    const showSkeleton = useDelayedVisible(isQueueHistoryInitialLoading);
    const styles = useActivityStyles();
    const desktopAutoLoad = useBreakpoint() === "expanded";
    const sentinelRef = useRef<HTMLDivElement | null>(null);
    const hasHistoryRows = items.length > 0;
    const filtersActive = hasActiveQueueHistoryFilters(filters);

    useInfiniteScroll({
        sentinelRef,
        hasMore,
        isLoading: isLoadingMore,
        enabled: desktopAutoLoad,
        onLoadMore: async () => { await loadMore(); },
    });

    return (
        <>
            {hasHistoryRows ? (
                <div className={styles.downloadList}>
                    {items.map((item) => {
                        const row = mapQueueHistoryItemToRow(item);
                        const isVideo = row.isVideo;
                        const isFailed = item.status === "failed" || Boolean(item.error);
                        const qualityOffers = queueProviderOffers({
                            type: item.type,
                            quality: row.quality ?? item.quality,
                            provider: item.provider,
                            providerId: item.providerId,
                            url: item.url,
                        });

                        return (
                            <div
                                key={`queue-history-${String(item.id)}`}
                                className={mergeClasses(
                                    styles.downloadItem,
                                    styles.queueHistoryItem,
                                    styles.queueHistoryItemStatic,
                                )}
                            >
                                <CoverThumb
                                    src={row.coverUrl}
                                    className={isVideo ? styles.downloadCoverVideo : styles.downloadCover}
                                    fallback={(
                                        <div className={isVideo ? styles.downloadCoverPlaceholderVideo : styles.downloadCoverPlaceholder}>
                                            {isVideo
                                                ? <Video24 style={{ width: 16, height: 16 }} />
                                                : <MusicNote224 style={{ width: 16, height: 16 }} />}
                                        </div>
                                    )}
                                />
                                <div className={styles.downloadInfo}>
                                    <div className={mergeClasses(styles.downloadHeaderRow, styles.downloadHeaderRowInline)}>
                                        <div className={mergeClasses(styles.downloadTitleRow, styles.downloadTitleRowInline)}>
                                            {row.navPath ? (
                                                <Link to={row.navPath} className={mergeClasses(styles.downloadTitle, styles.downloadTitleLink)}>
                                                    {row.title}
                                                </Link>
                                            ) : (
                                                <Text className={styles.downloadTitle} truncate>{row.title}</Text>
                                            )}
                                        </div>
                                        <div className={mergeClasses(styles.downloadArtistMetaRow, styles.downloadArtistMetaRowInline)}>
                                            {row.subtitle ? (
                                                <Text className={styles.downloadArtist} truncate>{row.subtitle}</Text>
                                            ) : null}
                                            <div className={mergeClasses(styles.downloadBadgeRow, styles.downloadBadgeRowInline)}>
                                                {qualityOffers.length > 0
                                                    ? <ProviderQualityRow size="small" offers={qualityOffers} />
                                                    : (row.quality
                                                        ? <QualityBadge quality={row.quality} size="small" />
                                                        : null)}
                                                {row.mediaBadge ? (
                                                    <MediaTypeBadge kind={row.mediaBadge.kind} label={row.mediaBadge.label} size="small" />
                                                ) : null}
                                            </div>
                                        </div>
                                    </div>
                                </div>
                                <div className={styles.queueHistoryTrailing}>
                                    <Text className={styles.queueHistoryTime}>{row.timeLabel}</Text>
                                    <div className={styles.queueHistoryStatus}>
                                        {renderHistoryStatusIndicator(
                                            item.status,
                                            item.error,
                                            item.outcome,
                                            item.warningMessage,
                                        )}
                                    </div>
                                </div>
                                {isFailed ? (
                                    <div className={styles.downloadActions} data-queue-control="true">
                                        <Button size="small" appearance="subtle" icon={<ArrowClockwise24 />} onClick={() => void retryItem(item.id, "history")} title="Retry" aria-label={`Retry ${row.title}`} />
                                    </div>
                                ) : null}
                                {row.error ? (
                                    <FailureNotice
                                        failure={item.failure}
                                        fallbackText={row.error}
                                        className={styles.queueFailureNotice}
                                    />
                                ) : item.outcome === "completedWithWarning" && item.warningMessage ? (
                                    <Text className={styles.queueHistoryErrorText}>{item.warningMessage}</Text>
                                ) : null}
                            </div>
                        );
                    })}
                    {hasMore ? (
                        <>
                            <div ref={sentinelRef} aria-hidden="true" />
                            <div className={styles.loadMoreRow}>
                                <Button appearance="subtle" onClick={() => void loadMore()} disabled={isLoadingMore}>
                                    {isLoadingMore ? "Loading..." : "Load more"}
                                </Button>
                            </div>
                        </>
                    ) : null}
                </div>
            ) : isQueueHistoryInitialLoading ? (
                showSkeleton ? <QueueListSkeleton rows={6} /> : null
            ) : hasQueueHistoryRefreshError ? (
                <ErrorState
                    title="History unavailable"
                    description={queueHistoryRefreshErrorMessage ?? "The history feed did not finish loading."}
                    minHeight="220px"
                    actions={<Button appearance="primary" onClick={() => void refetch()}>Retry</Button>}
                />
            ) : (
                <EmptyState
                    title={filtersActive ? "No matching history" : "Nothing has been downloaded yet"}
                    description={filtersActive ? "Try clearing the outcome or library filters." : undefined}
                    icon={<History24 />}
                    minHeight="220px"
                    compactMobile
                />
            )}
        </>
    );
}
