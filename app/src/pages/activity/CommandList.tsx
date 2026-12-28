import { useBreakpoint } from "@/hooks/useBreakpoint";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import {
    Button,
    Menu,
    MenuItemRadio,
    MenuList,
    MenuPopover,
    MenuTrigger,
    ProgressBar,
    Spinner,
    Text,
} from "@fluentui/react-components";
import {
  ArrowClockwise20Regular,
  ArrowClockwise20Filled,
  Clock24Regular,
  Clock24Filled,
  Dismiss20Regular,
  Dismiss20Filled,
  Filter24Regular,
  Filter24Filled,
  bundleIcon
} from "@fluentui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { FailureNotice } from "@/components/ui/FailureNotice";
import { CancelledStatusIcon, QueuedStatusIcon, SemanticStatusIcon } from "@/components/ui/SemanticStatusIcon";
import { ActivityListSkeleton } from "@/components/ui/LoadingSkeletons";
import { activityFeedQueryKey, useActivityFeed } from "@/hooks/useActivityFeed";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { activityInFlightFeedQueryKey, useActivityInFlightFeed } from "@/hooks/useActivityInFlightFeed";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import { systemTasksQueryKey } from "@/hooks/useSystemTasks";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { dispatchActivityRefresh } from "@/utils/appEvents";
import type { ActivityJobContract as ActivityJob } from "@contracts/status";
import CachedRefreshNotice from "./CachedRefreshNotice";
import { useActivityStyles } from "./activityStyles";
import {
    formatJobDescription,
    formatProgressStatus,
    formatRelativeTime,
    getActivityTypeIcon,
    matchesActivityFilter,
} from "./activityUtils";

const ArrowClockwise20 = bundleIcon(ArrowClockwise20Filled, ArrowClockwise20Regular);
const Dismiss20 = bundleIcon(Dismiss20Filled, Dismiss20Regular);
const Filter24 = bundleIcon(Filter24Filled, Filter24Regular);
const Clock24 = bundleIcon(Clock24Filled, Clock24Regular);

const COMMAND_FILTERS = [
    { value: "all", label: "All" },
    { value: "downloads", label: "Downloads & upgrades" },
    { value: "imports", label: "Imports" },
    { value: "metadata", label: "Metadata & scans" },
    { value: "curation", label: "Curation" },
] as const;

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
    if (description && description.toLowerCase() !== job.name.toLowerCase()) {
        parts.push(description);
    }

    const statusMessage = job.statusMessage?.trim() ?? "";
    if (statusMessage && (source === "queued" || (source === "running" && !parts.some((part) => part.includes(statusMessage))))) {
        parts.push(statusMessage);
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

/**
 * Commands the worker is running or has waiting, then the finished ones.
 * `children` go between them, because the finished list grows as you scroll.
 */
const CommandList = ({ children }: { children?: ReactNode }) => {
    const [activityFilter, setActivityFilter] = useState<string>("all");
    const [pendingCancelJob, setPendingCancelJob] = useState<ActivityJob | null>(null);
    const styles = useActivityStyles();
    const queryClient = useQueryClient();
    const { toast } = useToast();
    const { retryItem } = useQueueStatus();
    const cancelCommandMutation = useMutation({
        mutationFn: (id: number) => api.cancelCommand(id),
        onSuccess: async () => {
            setPendingCancelJob(null);
            dispatchActivityRefresh();
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: activityInFlightFeedQueryKey }),
                queryClient.invalidateQueries({ queryKey: activityFeedQueryKey }),
                queryClient.invalidateQueries({ queryKey: systemTasksQueryKey }),
            ]);
        },
        onError: (error: unknown) => {
            toast({
                title: "Failed to cancel task",
                description: error instanceof Error ? error.message : "Please try again.",
                variant: "destructive",
            });
        },
    });
    const {
        activityItems,
        hasMoreActivity,
        isLoadingMoreActivity,
        loadMoreActivity,
        isActivityInitialLoading,
        hasActivityRefreshError,
        activityRefreshErrorMessage,
        refetch: refetchActivity,
    } = useActivityFeed();
    const {
        inFlightActivityItems,
        hasNextPage: hasMoreInFlightActivity,
        isFetchingNextPage: isLoadingMoreInFlightActivity,
        fetchNextPage: loadMoreInFlightActivity,
        hasData: hasInFlightAnswer,
    } = useActivityInFlightFeed();

    const desktopAutoLoad = useBreakpoint() === "expanded";
    const activeSentinel = useRef<HTMLDivElement | null>(null);
    const historySentinel = useRef<HTMLDivElement | null>(null);
    useInfiniteScroll({
        sentinelRef: activeSentinel, hasMore: Boolean(hasMoreInFlightActivity),
        isLoading: isLoadingMoreInFlightActivity, enabled: desktopAutoLoad,
        onLoadMore: async () => { await loadMoreInFlightActivity(); },
    });
    useInfiniteScroll({
        sentinelRef: historySentinel, hasMore: hasMoreActivity,
        isLoading: isLoadingMoreActivity, enabled: desktopAutoLoad,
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
                return <QueuedStatusIcon size={24} aria-label="Waiting" />;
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
        const canCancel = (source === "running" || source === "queued") && Number.isFinite(retryJobId);
        const isCancelling = cancelCommandMutation.isPending && cancelCommandMutation.variables === retryJobId;
        const cancelLabel = `Cancel ${job.name}`;
        const canRetry = source === "history"
            && Number.isFinite(retryJobId)
            && job.error
            && isRetryableJob(job)
            && !hasSupersedingSuccess(job);
        const description = formatActivityDescription(job, source);

        const progressView = source === "running"
            ? formatProgressStatus({ progress: job.progress })
            : null;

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
                                {job.name}
                            </Text>
                            {description ? (
                                <Text size={200} className={styles.activityInlineDescription}>
                                    {description}
                                </Text>
                            ) : null}
                            {progressView ? (
                                <div className={styles.activityProgressRow}>
                                    <ProgressBar
                                        className={styles.activityProgressBar}
                                        value={progressView.barValue}
                                        aria-label={`Progress of ${job.name}`}
                                    />
                                    {progressView.label ? (
                                        <Text className={styles.activityProgressText}>{progressView.label}</Text>
                                    ) : null}
                                </div>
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
                            {canCancel ? (
                                <Button
                                    size="small"
                                    appearance="subtle"
                                    icon={<Dismiss20 />}
                                    aria-label={cancelLabel}
                                    title={cancelLabel}
                                    disabled={isCancelling}
                                    onClick={() => {
                                        if (source === "running") {
                                            setPendingCancelJob(job);
                                        } else {
                                            cancelCommandMutation.mutate(retryJobId);
                                        }
                                    }}
                                />
                            ) : null}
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

    return (
        <div className={styles.page}>
            <CachedRefreshNotice
                visible={showCachedNotice}
                cachedLabel="activity"
                errorMessage={activityRefreshErrorMessage || undefined}
            />

            {showUnavailableState ? (
                <>
                    <ErrorState
                        title="Activity unavailable"
                        description={activityRefreshErrorMessage || "Unable to load activity right now."}
                        actions={<Button onClick={() => void refetchActivity()}>Retry</Button>}
                    />
                    {children}
                </>
            ) : (
                <>
                    <SettingsSection id="active-commands" title="Now" description="Tasks that run now, and those that wait and why.">
                        {hasActiveOrPendingEntries ? (
                            <div className={styles.activityList}>
                                {renderSection("Running", runningEntries, "running")}
                                {renderSection("Waiting", queuedEntries, "queued")}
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
                            <Text className={styles.activityIdleLine}>{hasInFlightAnswer ? "Nothing is running." : "Loading…"}</Text>
                        )}
                    </SettingsSection>

                    {children}

                    <SettingsSection
                        id="recent-commands"
                        title="Recent"
                        description="Finished commands, newest first."
                        actions={(
                            <Menu
                                checkedValues={{ filter: [activityFilter] }}
                                onCheckedValueChange={(_, data) => setActivityFilter(data.checkedItems[0] ?? "all")}
                            >
                                <MenuTrigger disableButtonEnhancement>
                                    <Button appearance="subtle" icon={<Filter24 />} aria-label="Filter commands">
                                        {activityFilter === "all"
                                            ? "Filter"
                                            : COMMAND_FILTERS.find((option) => option.value === activityFilter)?.label}
                                    </Button>
                                </MenuTrigger>
                                <MenuPopover>
                                    <MenuList>
                                        {COMMAND_FILTERS.map((option) => (
                                            <MenuItemRadio key={option.value} name="filter" value={option.value}>
                                                {option.label}
                                            </MenuItemRadio>
                                        ))}
                                    </MenuList>
                                </MenuPopover>
                            </Menu>
                        )}
                    >
                        {historyEntries.length > 0 || hasMoreActivity ? (
                            <div className={styles.activityList}>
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
                        ) : showInitialLoadingState ? (
                            showInitialSkeleton ? <ActivityListSkeleton rows={6} /> : null
                        ) : (
                            <EmptyState
                                title={activityFilter === "all" ? "No commands have run yet" : "No matching commands"}
                                icon={<Clock24 />}
                                minHeight="220px"
                                compactMobile
                            />
                        )}
                    </SettingsSection>
                </>
            )}

            <ConfirmDialog
                open={pendingCancelJob !== null}
                busy={cancelCommandMutation.isPending}
                title={pendingCancelJob ? `Cancel ${pendingCancelJob.name}?` : "Cancel running task?"}
                confirm={{ children: "Cancel task" }}
                onCancel={() => setPendingCancelJob(null)}
                onConfirm={() => {
                    if (!pendingCancelJob) return;
                    const id = Number(pendingCancelJob.id);
                    if (Number.isFinite(id)) {
                        cancelCommandMutation.mutate(id);
                    }
                }}
            >
                {pendingCancelJob
                    ? `"${pendingCancelJob.name}" is currently running. Stopping it now will interrupt work in progress.`
                    : null}
            </ConfirmDialog>
        </div>
    );
};

export default CommandList;
