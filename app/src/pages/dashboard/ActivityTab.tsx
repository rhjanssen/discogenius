import { useBreakpoint } from "@/hooks/useBreakpoint";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useCallback, useMemo, useRef } from "react";
import {
    Button,
    Spinner,
    Subtitle2,
    Text,
} from "@fluentui/react-components";
import {
  ArrowClockwise20Regular,
  ArrowClockwise20Filled,
  Clock24Regular,
  Clock24Filled,
  bundleIcon
} from "@fluentui/react-icons";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { FailureNotice } from "@/components/ui/FailureNotice";
import { CancelledStatusIcon, QueuedStatusIcon, SemanticStatusIcon } from "@/components/ui/SemanticStatusIcon";
import { ActivityListSkeleton } from "@/components/ui/LoadingSkeletons";
import { useActivityFeed } from "@/hooks/useActivityFeed";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useActivityInFlightFeed } from "@/hooks/useActivityInFlightFeed";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import type { ActivityJobContract as ActivityJob } from "@contracts/status";
import CachedRefreshNotice from "./CachedRefreshNotice";
import { useDashboardStyles } from "./dashboardStyles";
import {
    formatJobDescription,
    formatJobType,
    formatRelativeTime,
    getActivityTypeIcon,
    matchesActivityFilter,
} from "./dashboardUtils";

const ArrowClockwise20 = bundleIcon(ArrowClockwise20Filled, ArrowClockwise20Regular);
const Clock24 = bundleIcon(Clock24Filled, Clock24Regular);

type ActivityTabProps = {
    activityFilter: string;
    isActive: boolean;
};

type ActivitySource = "running" | "queued" | "history";
type EventLevel = "success" | "warning" | "error" | "info";

type ActivityEntry = {
    job: ActivityJob;
    source: ActivitySource;
    sortTime: number;
};

function getJobPayload(job: ActivityJob): Record<string, unknown> | null {
    if (!job?.payload) return null;
    if (typeof job.payload === "string") {
        try {
            return JSON.parse(job.payload) as Record<string, unknown>;
        } catch {
            return null;
        }
    }
    return typeof job.payload === "object" ? (job.payload as Record<string, unknown>) : null;
}

function getJobProviderId(job: ActivityJob): string {
    const payload = getJobPayload(job);
    return String(payload?.providerId || "").trim();
}

function getJobMediaType(job: ActivityJob): string {
    const payload = getJobPayload(job);
    const payloadType = String(payload?.type || "").trim();
    if (payloadType) return payloadType;

    switch (job?.type) {
        case "DownloadAlbum":
            return "album";
        case "DownloadTrack":
            return "track";
        case "DownloadVideo":
            return "video";
        default:
            return "";
    }
}

function getActivitySortTime(job: ActivityJob, source: ActivitySource): number {
    const timestamp = source === "history"
        ? Number(job.endTime || job.startTime || 0)
        : Number(job.startTime || 0);
    return Number.isFinite(timestamp) ? timestamp : 0;
}

function compareHistoryActivityEntries(left: ActivityEntry, right: ActivityEntry): number {
    if (left.sortTime !== right.sortTime) {
        return right.sortTime - left.sortTime;
    }

    return Number(right.job.id || 0) - Number(left.job.id || 0);
}

function humanizeActivityReason(value: unknown): string {
    const reason = String(value || "").trim().replace(/_/g, " ");
    if (!reason) return "";
    return reason.charAt(0).toUpperCase() + reason.slice(1);
}

function formatActivityDescription(job: ActivityJob, source: ActivitySource): string {
    const payload = getJobPayload(job);
    const parts: string[] = [];

    const description = formatJobDescription(job);
    if (description) {
        parts.push(description);
    }

    if (source === "queued" && job.statusMessage) {
        parts.push(job.statusMessage);
    }

    const reason = humanizeActivityReason(payload?.reason);
    if (reason) {
        parts.push(reason);
    }

    if (payload?.originalJobId) {
        parts.push(`retry of #${String(payload.originalJobId)}`);
    }

    if (job.status === "cancelled") {
        parts.push("Cancelled");
    }

    // Lighter separator than the old " | " pipes so dense pending rows read cleaner.
    return parts.join(" · ");
}

function buildSectionEntries(jobs: ActivityJob[], source: ActivitySource, activityFilter: string): ActivityEntry[] {
    const entries = jobs
        .filter((job) => matchesActivityFilter(job, activityFilter))
        .map((job) => ({ job, source, sortTime: getActivitySortTime(job, source) }));

    if (source === "history") {
        entries.sort(compareHistoryActivityEntries);
    }

    return entries;
}

const ActivityTab = ({
    activityFilter,
    isActive,
}: ActivityTabProps) => {
    const styles = useDashboardStyles();
    const { retryItem } = useQueueStatus();
    const {
        activityItems,
        hasMoreActivity,
        isLoadingMoreActivity,
        loadMoreActivity,
        isActivityInitialLoading,
        hasActivityRefreshError,
        activityRefreshErrorMessage,
        refetch: refetchActivity,
    } = useActivityFeed({ enabled: isActive });
    const {
        inFlightActivityItems,
        hasNextPage: hasMoreInFlightActivity,
        isFetchingNextPage: isLoadingMoreInFlightActivity,
        fetchNextPage: loadMoreInFlightActivity,
    } = useActivityInFlightFeed({ enabled: isActive });

    const desktopAutoLoad = useBreakpoint() === "expanded";
    const activeSentinel = useRef<HTMLDivElement | null>(null);
    const historySentinel = useRef<HTMLDivElement | null>(null);
    useInfiniteScroll({
        sentinelRef: activeSentinel, hasMore: Boolean(hasMoreInFlightActivity),
        isLoading: isLoadingMoreInFlightActivity, enabled: isActive && desktopAutoLoad,
        onLoadMore: async () => { await loadMoreInFlightActivity(); },
    });
    useInfiniteScroll({
        sentinelRef: historySentinel, hasMore: hasMoreActivity,
        isLoading: isLoadingMoreActivity, enabled: isActive && desktopAutoLoad,
        onLoadMore: async () => { await loadMoreActivity(); },
    });

    const historyJobs = useMemo(
        () => activityItems.filter((job) => ["completed", "failed", "cancelled"].includes(String(job.status || ""))),
        [activityItems],
    );

    const runningJobs = useMemo(
        () => inFlightActivityItems.filter((job) => ["started"].includes(String(job.status || ""))),
        [inFlightActivityItems],
    );

    const queuedJobs = useMemo(
        () => inFlightActivityItems.filter((job) => String(job.status || "") === "queued"),
        [inFlightActivityItems],
    );

    const isRetryableJob = (job: ActivityJob) => {
        const type = job?.type || "";
        return type === "DownloadAlbum"
            || type === "DownloadTrack"
            || type === "DownloadVideo"
            || type === "ImportDownload";
    };

    const hasSupersedingSuccess = useCallback((job: ActivityJob) => {
        if (job?.type !== "ImportDownload" || !job?.error) return false;

        const providerId = getJobProviderId(job);
        const mediaType = getJobMediaType(job);
        if (!providerId || !mediaType) return false;

        const jobTime = Number(job?.endTime || job?.startTime || 0);
        const recoveredInHistory = historyJobs.some((candidate) => {
            if (candidate?.status !== "completed") return false;
            return getJobProviderId(candidate) === providerId
                && getJobMediaType(candidate) === mediaType
                && Number(candidate?.endTime || candidate?.startTime || 0) > jobTime;
        });

        if (recoveredInHistory) return true;

        return inFlightActivityItems.some((candidate) => {
            if (!candidate || !["started", "queued"].includes(candidate.status || "")) return false;
            return getJobProviderId(candidate) === providerId && getJobMediaType(candidate) === mediaType;
        });
    }, [historyJobs, inFlightActivityItems]);

    const runningEntries = useMemo(
        () => buildSectionEntries(runningJobs, "running", activityFilter),
        [activityFilter, runningJobs],
    );

    const queuedEntries = useMemo(
        () => buildSectionEntries(queuedJobs, "queued", activityFilter),
        [activityFilter, queuedJobs],
    );

    const historyEntries = useMemo(
        () => buildSectionEntries(historyJobs, "history", activityFilter),
        [activityFilter, historyJobs],
    );

    const getStatusIcon = (level: EventLevel, status?: string | null) => {
        if (status === "cancelled") {
            return <CancelledStatusIcon size={24} aria-label="Cancelled" />;
        }
        switch (level) {
            case "success":
                return <SemanticStatusIcon status="success" size={24} title="Completed" />;
            case "warning":
                return <SemanticStatusIcon status="warning" size={24} title="Warning" />;
            case "error":
                return <SemanticStatusIcon status="error" size={24} title="Failed" />;
            default:
                return <QueuedStatusIcon size={24} aria-label="Queued" />;
        }
    };

    const renderActivityEntry = (entry: ActivityEntry) => {
        const { job, source } = entry;
        const warningMessage = typeof job.warningMessage === "string" && job.warningMessage.trim()
            ? job.warningMessage.trim()
            : (typeof (job.payload as { warningMessage?: unknown } | null | undefined)?.warningMessage === "string"
                ? String((job.payload as { warningMessage: string }).warningMessage).trim()
                : "");
        const completedWithWarning = job.status === "completed"
            && (job.outcome === "completedWithWarning"
                || (job.payload as { outcome?: string } | null | undefined)?.outcome === "completedWithWarning");
        const currentError = source === "history" ? job.error : null;
        const level: EventLevel = currentError
            ? "error"
            : job.status === "failed"
                ? "error"
                : completedWithWarning
                    ? "warning"
                    : job.status === "completed"
                        ? "success"
                        : "info";

        const retryJobId = Number(job.id);
        const canRetry = source === "history"
            && Number.isFinite(retryJobId)
            && job.error
            && isRetryableJob(job)
            && !hasSupersedingSuccess(job);
        const description = formatActivityDescription(job, source);

        return (
            <div key={`${source}-${String(job.id)}`} className={styles.activityItem}>
                <div className={styles.activityLeading}>
                    <div className={source === "history" ? styles.activityLeadingContent : styles.activityLeadingContentCompact}>
                        {source === "running"
                            ? <Spinner size="extra-tiny" aria-label="Running" />
                            : getStatusIcon(level, job.status)}
                        <span className={styles.activityIconOffset}>{getActivityTypeIcon(job)}</span>
                    </div>
                </div>
                <div className={styles.activityContent}>
                    <div className={styles.activitySummaryRow}>
                        <div className={styles.activityTitleStack}>
                            <Text weight="semibold" size={300} className={styles.activityTitleText}>
                                {formatJobType(job)}
                            </Text>
                            {description ? (
                                <Text size={200} className={styles.activityInlineDescription}>
                                    {description}
                                </Text>
                            ) : null}
                            {currentError ? (
                                <FailureNotice failure={job.failure} fallbackText={currentError} className={styles.activityErrorText} />
                            ) : null}
                            {!currentError && job.error ? (
                                <Text size={200} className={styles.activityInlineDescription}>
                                    Previous attempt: {job.failure?.summary ?? job.error}
                                </Text>
                            ) : null}
                            {!job.error && completedWithWarning ? (
                                <Text size={200} className={styles.activityInlineDescription}>
                                    {warningMessage || "Completed with warning"}
                                </Text>
                            ) : null}
                        </div>
                        <div className={styles.activityTimeActions}>
                            <Text className={styles.activityTime}>
                                {formatRelativeTime(source === "history" ? (job.endTime || job.startTime) : job.startTime)}
                            </Text>
                            {canRetry ? (
                                <Button
                                    size="small"
                                    appearance="subtle"
                                    icon={<ArrowClockwise20 />}
                                    aria-label="Retry job"
                                    title="Retry job"
                                    onClick={() => retryItem(retryJobId, "history")}
                                />
                            ) : null}
                        </div>
                    </div>
                </div>
            </div>
        );
    };

    const renderSection = (label: string, entries: ActivityEntry[], source: ActivitySource) => {
        if (entries.length === 0) {
            return null;
        }

        return (
            <section key={source} className={styles.activitySection} aria-label={label}>
                <div className={styles.activitySectionHeader}>
                    <Text size={200} weight="semibold" className={styles.activitySectionLabel}>{label}</Text>
                </div>
                <div className={styles.activitySectionItems}>
                    {entries.map((entry) => renderActivityEntry(entry))}
                </div>
            </section>
        );
    };

    const showCachedNotice = hasActivityRefreshError && (runningEntries.length > 0 || queuedEntries.length > 0 || historyEntries.length > 0);
    const showUnavailableState = hasActivityRefreshError && runningEntries.length === 0 && queuedEntries.length === 0 && historyEntries.length === 0;
    const showInitialLoadingState = isActivityInitialLoading
        && runningEntries.length === 0
        && queuedEntries.length === 0
        && historyEntries.length === 0;
    // Shared delayed-loading policy: no skeleton flash for sub-second loads.
    const showInitialSkeleton = useDelayedVisible(showInitialLoadingState);
    const hasActiveOrPendingEntries = runningEntries.length > 0 || queuedEntries.length > 0;

    if (showInitialLoadingState && !showUnavailableState) {
        if (!showInitialSkeleton) {
            return <div className={styles.tabSection} />;
        }
        // Mirror the real Active/History dual-column layout so the skeleton
        // matches the predictable page structure (Fluent skeleton guidance).
        return (
            <div className={styles.tabSection}>
                <div className={styles.queueColumnsWrapper}>
                    <div className={styles.queueSection}>
                        <div className={styles.queueSectionHeader}>
                            <div className={styles.queueSectionHeading}>
                                <Subtitle2 className={styles.queueSectionTitle}>Active</Subtitle2>
                            </div>
                        </div>
                        <ActivityListSkeleton rows={4} />
                    </div>
                    <div className={styles.queueSection}>
                        <div className={styles.queueSectionHeader}>
                            <div className={styles.queueSectionHeading}>
                                <Subtitle2 className={styles.queueSectionTitle}>History</Subtitle2>
                            </div>
                        </div>
                        <ActivityListSkeleton rows={4} />
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className={styles.tabSection}>
            <CachedRefreshNotice
                visible={showCachedNotice}
                cachedLabel="activity"
                errorMessage={activityRefreshErrorMessage || undefined}
            />

            {showUnavailableState ? (
                <ErrorState
                    title="Activity unavailable"
                    description={activityRefreshErrorMessage || "Unable to load activity right now."}
                    actions={<Button onClick={() => void refetchActivity()}>Retry</Button>}
                />
            ) : (
                <div className={styles.queueColumnsWrapper}>
                    <div className={styles.queueSection}>
                        <div className={styles.queueSectionHeader}>
                            <div className={styles.queueSectionHeading}>
                                <Subtitle2 className={styles.queueSectionTitle}>Active</Subtitle2>
                            </div>
                        </div>
                        {hasActiveOrPendingEntries ? (
                            <div className={styles.activityList}>
                                {renderSection("Running", runningEntries, "running")}
                                {renderSection("Queued", queuedEntries, "queued")}
                                {hasMoreInFlightActivity ? (
                                    <div className={styles.loadMoreRow}>
                                        <div ref={activeSentinel} aria-hidden="true" />
                                        <Button appearance="subtle" onClick={() => void loadMoreInFlightActivity()} disabled={isLoadingMoreInFlightActivity}>
                                            {isLoadingMoreInFlightActivity ? "Loading..." : "Load more pending"}
                                        </Button>
                                    </div>
                                ) : null}
                            </div>
                        ) : (
                            <EmptyState
                                title="No active jobs"
                                icon={<Clock24 />}
                                minHeight="220px"
                                compactMobile
                            />
                        )}
                    </div>

                    <div className={styles.queueSection}>
                        <div className={styles.queueSectionHeader}>
                            <div className={styles.queueSectionHeading}>
                                <Subtitle2 className={styles.queueSectionTitle}>History</Subtitle2>
                            </div>
                        </div>
                        {historyEntries.length > 0 ? (
                            <div className={styles.activityList}>
                                <section className={styles.activitySection} aria-label="Recent">
                                    <div className={styles.activitySectionItems}>
                                        {historyEntries.map((entry) => renderActivityEntry(entry))}
                                        {hasMoreActivity ? (
                                            <div className={styles.loadMoreRow}>
                                                <div ref={historySentinel} aria-hidden="true" />
                                                <Button appearance="subtle" onClick={() => void loadMoreActivity()} disabled={isLoadingMoreActivity}>
                                                    {isLoadingMoreActivity ? "Loading..." : "Load more"}
                                                </Button>
                                            </div>
                                        ) : null}
                                    </div>
                                </section>
                            </div>
                        ) : (
                            <EmptyState
                                title="No job history yet"
                                icon={<Clock24 />}
                                minHeight="220px"
                                compactMobile
                            />
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};

export default ActivityTab;
