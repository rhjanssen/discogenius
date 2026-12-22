import { useBreakpoint } from "@/hooks/useBreakpoint";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useQueueHistoryFeed } from "@/hooks/useQueueHistoryFeed";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import { QueueListSkeleton } from "@/components/ui/LoadingSkeletons";
import { PageHeader } from "@/components/ui/PageHeader";
import { CoverThumb } from "@/components/ui/CoverThumb";
import { useRef, useState } from "react";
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
    mergeClasses,
    Text,
    tokens,
    makeStyles,
    type MenuProps,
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
import { Link } from "react-router-dom";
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
import { formatRelativeTime } from "./activityUtils";
import {
    QUEUE_HISTORY_MEDIA_KIND_OPTIONS,
    QUEUE_HISTORY_OUTCOME_OPTIONS,
    countActiveQueueHistoryFilters,
    defaultQueueHistoryFilters,
    hasActiveQueueHistoryFilters,
    type QueueHistoryFilters,
    type QueueHistoryMediaKindFilter,
    type QueueHistoryOutcomeFilter,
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

function QueueHistoryFilterMenu({
    filters,
    onFiltersChange,
}: {
    filters: QueueHistoryFilters;
    onFiltersChange: (next: QueueHistoryFilters) => void;
}) {
    const styles = useFilterStyles();
    const activeCount = countActiveQueueHistoryFilters(filters);
    const checkedValues: Record<string, string[]> = {
        outcome: filters.outcomes,
        mediaKind: filters.mediaKinds,
    };

    const handleCheckedValueChange: MenuProps["onCheckedValueChange"] = (_event, data) => {
        if (data.name === "outcome") {
            onFiltersChange({
                ...filters,
                outcomes: data.checkedItems as QueueHistoryOutcomeFilter[],
            });
            return;
        }

        if (data.name === "mediaKind") {
            onFiltersChange({
                ...filters,
                mediaKinds: data.checkedItems as QueueHistoryMediaKindFilter[],
            });
        }
    };

    return (
        <Menu checkedValues={checkedValues} onCheckedValueChange={handleCheckedValueChange}>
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
                    <MenuGroup>
                        <MenuGroupHeader>Outcome</MenuGroupHeader>
                        {QUEUE_HISTORY_OUTCOME_OPTIONS.map((option) => (
                            <MenuItemCheckbox key={option.value} name="outcome" value={option.value}>
                                {option.label}
                            </MenuItemCheckbox>
                        ))}
                    </MenuGroup>
                    <MenuDivider />
                    <MenuGroup>
                        <MenuGroupHeader>Library</MenuGroupHeader>
                        {QUEUE_HISTORY_MEDIA_KIND_OPTIONS.map((option) => (
                            <MenuItemCheckbox key={option.value} name="mediaKind" value={option.value}>
                                {option.label}
                            </MenuItemCheckbox>
                        ))}
                    </MenuGroup>
                </MenuList>
            </MenuPopover>
        </Menu>
    );
}

/** Finished downloads and imports, newest first. */
export default function HistoryPage() {
    const [filters, setFilters] = useState<QueueHistoryFilters>(defaultQueueHistoryFilters);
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
        <div className={styles.page}>
            <PageHeader
                title="History"
                actions={<QueueHistoryFilterMenu filters={filters} onFiltersChange={setFilters} />}
            />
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
        </div>
    );
}
