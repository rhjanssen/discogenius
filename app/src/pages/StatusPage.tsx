import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
    Accordion,
    AccordionHeader,
    AccordionItem,
    AccordionPanel,
    Badge,
    Button,
    Caption1,
    Spinner,
    Text,
    Title3,
    makeStyles,
    mergeClasses,
    tokens,
} from "@fluentui/react-components";
import {
    CheckmarkCircle20Filled,
    ErrorCircle20Filled,
    Info20Filled,
    Warning20Filled,
} from "@fluentui/react-icons";
import type { HealthCheckResultContract, SystemStatusContract } from "@contracts/system-status";
import {
    UnmatchedArtistMatchDialog,
    type UnmatchedArtistTarget,
} from "@/components/settings/UnmatchedArtistMatchDialog";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { ErrorState } from "@/components/ui/ContentState";
import { PageHeader } from "@/components/ui/PageHeader";
import { useLibraryStats } from "@/hooks/useLibrary";
import { useNoServiceConnected } from "@/hooks/useNoServiceConnected";
import { useToast } from "@/hooks/useToast";
import { api, type ProviderDiagnosticsResponse, type StreamingProviderStatus } from "@/services/api";
import { cardSurfaceStyles } from "@/theme/materials";
import { catalogSourceLabel } from "@/utils/catalogSource";
import { formatCompactNumber, formatFileSize } from "@/utils/format";
import { formatSourceProviderLabel } from "@/utils/sourceProvider";

const useStyles = makeStyles({
    page: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXXL,
    },
    statsGrid: {
        display: "grid",
        gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
        gap: tokens.spacingHorizontalS,
        "@media (min-width: 641px)": {
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
        },
    },
    statCard: {
        ...cardSurfaceStyles,
        padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL}`,
        display: "flex",
        flexDirection: "column",
    },
    muted: { color: tokens.colorNeutralForeground3 },
    row: {
        display: "flex",
        alignItems: "center",
        columnGap: tokens.spacingHorizontalM,
        rowGap: tokens.spacingVerticalS,
        padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL}`,
        borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
        ":last-child": { borderBottom: "none" },
        "@media (max-width: 640px)": { flexWrap: "wrap" },
    },
    rowText: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 0",
        minWidth: 0,
        overflowWrap: "anywhere",
    },
    rowActions: {
        display: "flex",
        gap: tokens.spacingHorizontalS,
        marginLeft: "auto",
    },
    icon: { flexShrink: 0 },
    ok: { color: tokens.colorPaletteGreenForeground1 },
    info: { color: tokens.colorNeutralForeground3 },
    warning: { color: tokens.colorPaletteYellowForeground1 },
    error: { color: tokens.colorPaletteRedForeground1 },
    plainList: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXS,
        margin: 0,
        padding: `0 ${tokens.spacingHorizontalS} ${tokens.spacingVerticalM}`,
        listStyleType: "none",
        overflowWrap: "anywhere",
    },
    loading: {
        display: "flex",
        justifyContent: "center",
        padding: tokens.spacingVerticalXXXL,
    },
});

const STAT_CARDS = [
    { key: "artists", label: "Artists" },
    { key: "albums", label: "Albums" },
    { key: "tracks", label: "Tracks" },
    { key: "videos", label: "Videos" },
] as const;

function LibraryStatCards() {
    const styles = useStyles();
    const { data } = useLibraryStats();
    return (
        <section className={styles.statsGrid} aria-label="Library totals">
            {STAT_CARDS.map(({ key, label }) => (
                <div key={key} className={styles.statCard}>
                    <Caption1 className={styles.muted}>{label}</Caption1>
                    <Title3>{formatCompactNumber(data?.[key]?.downloaded)}</Title3>
                    <Caption1 className={styles.muted}>
                        {`of ${formatCompactNumber(data?.[key]?.monitored)} monitored`}
                    </Caption1>
                </div>
            ))}
        </section>
    );
}

const MARKS = {
    ok: { Icon: CheckmarkCircle20Filled, label: "OK" },
    info: { Icon: Info20Filled, label: "Note" },
    warning: { Icon: Warning20Filled, label: "Warning" },
    error: { Icon: ErrorCircle20Filled, label: "Error" },
} as const;

function StatusRow({ status, title, details, children }: {
    status: keyof typeof MARKS;
    title: string;
    details?: ReactNode;
    children?: ReactNode;
}) {
    const styles = useStyles();
    const { Icon, label } = MARKS[status];
    return (
        <div className={styles.row}>
            <Icon className={mergeClasses(styles.icon, styles[status])} aria-label={label} role="img" />
            <div className={styles.rowText}>
                <Text>{title}</Text>
                {details ? <Caption1 className={styles.muted}>{details}</Caption1> : null}
            </div>
            {children ? <div className={styles.rowActions}>{children}</div> : null}
        </div>
    );
}

/** Where a problem is solved, by the check that found it. */
const NEXT_STEP: Partial<Record<string, { label: string; path: string }>> = {
    "providers.auth": { label: "Open services", path: "/settings/streaming-providers" },
    "scheduler.tasks": { label: "Open tasks", path: "/system/tasks" },
    "commands.queue": { label: "Open tasks", path: "/system/tasks" },
    "files.recovery": { label: "Open tasks", path: "/system/tasks" },
    "files.damaged": { label: "Open monitoring", path: "/settings/monitoring" },
    "database.deep": { label: "Open backups", path: "/system/backups" },
    "imports.health": { label: "Open queue", path: "/activity/queue" },
    "downloads.offerBugs": { label: "Open history", path: "/activity/history" },
};

function HealthSection({ status }: { status: SystemStatusContract }) {
    const styles = useStyles();
    const navigate = useNavigate();
    const noServiceConnected = useNoServiceConnected();
    const { paths, tools, subsystems, controls, runtime, issues } = status;
    const passed = [
        paths.config, paths.database, paths.download, paths.library.music, paths.library.spatial, paths.library.video,
        paths.runtime.tiddl, tools.ffmpeg, tools.tiddl,
        subsystems.database.schema, subsystems.database.wal, subsystems.database.storage, subsystems.database.deep,
        subsystems.commandQueue, subsystems.scheduledTasks, subsystems.imports, subsystems.providerAuth,
    ].filter((check: HealthCheckResultContract) => check.status === "ok");
    const writeLock = runtime?.commands?.sqliteWriteLock ?? null;
    const downloads = controls.downloadQueue.disabled
        ? "Downloads are turned off on this server"
        : controls.downloadQueue.isPaused ? "Downloads are paused" : null;
    const problems = [...issues].sort((left, right) => Number(right.status === "error") - Number(left.status === "error"));
    const open = (path: string) => () => { navigate(path); };

    return (
        <SettingsSection id="health" title="Health" description="What needs you, and what works.">
            <SettingsCard>
                {problems.length === 0 && !noServiceConnected ? <StatusRow status="ok" title="Everything works" /> : null}
                {problems.map((issue) => {
                    const next = NEXT_STEP[issue.scope];
                    return (
                        <StatusRow key={issue.scope} status={issue.status} title={issue.message}>
                            {next ? <Button onClick={open(next.path)}>{next.label}</Button> : null}
                        </StatusRow>
                    );
                })}
                {noServiceConnected ? (
                    <StatusRow status="info" title="No streaming service connected, so nothing can be downloaded">
                        <Button onClick={open("/settings/streaming-providers")}>Connect a service</Button>
                    </StatusRow>
                ) : null}
                {downloads ? (
                    <StatusRow status="info" title={downloads}>
                        <Button onClick={open("/activity/queue")}>Open queue</Button>
                    </StatusRow>
                ) : null}
                <Accordion collapsible multiple>
                    <AccordionItem value="passed">
                        <AccordionHeader>{`${passed.length} checks passed`}</AccordionHeader>
                        <AccordionPanel>
                            <ul className={styles.plainList}>
                                {passed.map((check) => <li key={check.scope}><Text size={200}>{check.message}</Text></li>)}
                            </ul>
                        </AccordionPanel>
                    </AccordionItem>
                    {writeLock ? (
                        <AccordionItem value="technical">
                            <AccordionHeader>Technical details</AccordionHeader>
                            <AccordionPanel>
                                <ul className={styles.plainList}>
                                    <li><Text size={200}>
                                        {`Longest database write: ${formatDurationMs(writeLock.longestHoldMs)}${writeLock.longestHoldLabel ? ` (${writeLock.longestHoldLabel})` : ""}`}
                                    </Text></li>
                                    <li><Text size={200}>{`Longest wait for the database: ${formatDurationMs(writeLock.maxWaitMs)}`}</Text></li>
                                    {writeLock.held ? (
                                        <li><Text size={200}>
                                            {`Writing now: ${writeLock.heldByLabel ?? "unknown"}, for ${formatDurationMs(writeLock.heldForMs)}, ${writeLock.queueDepth} waiting`}
                                        </Text></li>
                                    ) : null}
                                </ul>
                            </AccordionPanel>
                        </AccordionItem>
                    ) : null}
                </Accordion>
            </SettingsCard>
        </SettingsSection>
    );
}

function ProviderRow({ provider, diagnostics }: { provider: StreamingProviderStatus; diagnostics?: ProviderDiagnosticsResponse }) {
    // A service you do not use has nothing to repair.
    const problems = provider.authenticated
        ? (diagnostics?.diagnostics ?? []).filter((diagnostic) => diagnostic.status !== "ok" && diagnostic.status !== "unknown")
        : [];
    const status = problems.some((problem) => problem.status === "error") ? "error"
        : problems.length > 0 ? "warning"
            : provider.authenticated ? "ok" : "info";
    return (
        <StatusRow
            status={status}
            title={provider.name}
            details={problems.length > 0 ? problems.map((problem) => problem.message).join(" · ") : provider.authenticated ? "Connected" : "Not connected"}
        />
    );
}

function formatDurationMs(ms: number): string {
    if (!Number.isFinite(ms) || ms < 1_000) return `${Math.max(0, Math.round(ms))} ms`;
    if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1_000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatBytes(bytes: number): string {
    return bytes === 0 ? "0 B" : formatFileSize(bytes);
}

function StorageMetricRow({ label, value, details, children }: {
    label: string;
    value: string;
    details?: ReactNode;
    children?: ReactNode;
}) {
    const styles = useStyles();
    return (
        <div className={styles.row}>
            <div className={styles.rowText}>
                <Text>{label}</Text>
                {details ? <Caption1 className={styles.muted}>{details}</Caption1> : null}
            </div>
            <div className={styles.rowActions}>
                <Text weight="semibold">{value}</Text>
                {children}
            </div>
        </div>
    );
}

function StorageSection() {
    const styles = useStyles();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [refreshing, setRefreshing] = useState(false);
    const {
        data: storage,
        isLoading,
        error,
        refetch,
    } = useQuery({
        queryKey: ["system-status", "storage"],
        queryFn: () => api.getStorageUsage(false),
        staleTime: 60_000,
    });

    const handleRefresh = async () => {
        setRefreshing(true);
        try {
            const fresh = await api.getStorageUsage(true);
            queryClient.setQueryData(["system-status", "storage"], fresh);
        } catch {
            void refetch();
        } finally {
            setRefreshing(false);
        }
    };

    const dbDetails = storage
        ? [
            `Data ${formatBytes(storage.database.bytes)}`,
            `WAL ${formatBytes(storage.database.walBytes)}`,
            ...(storage.database.shmBytes > 0 ? [`SHM ${formatBytes(storage.database.shmBytes)}`] : []),
        ].join(" · ")
        : undefined;

    const backupDetails = storage
        ? [
            `${storage.backups.count} ${storage.backups.count === 1 ? "backup" : "backups"}`,
            ...(storage.backups.partialCount > 0
                ? [`${storage.backups.partialCount} partial ${storage.backups.partialCount === 1 ? "file" : "files"} (${formatBytes(storage.backups.partialBytes)})`]
                : []),
        ].join(" · ")
        : undefined;

    return (
        <SettingsSection
            id="storage"
            title="Storage"
            description="Disk usage under the config folder. Archival covers inside your library folders are kept separate and are never treated as cache."
            actions={(
                <Button disabledFocusable={isLoading || refreshing} onClick={() => void handleRefresh()}>
                    {refreshing ? "Refreshing…" : "Refresh"}
                </Button>
            )}
        >
            <SettingsCard>
                {isLoading && !storage ? (
                    <div className={styles.row}><Spinner size="tiny" label="Calculating storage usage…" /></div>
                ) : error && !storage ? (
                    <StatusRow status="warning" title="Couldn’t calculate storage usage" details={error instanceof Error ? error.message : "Request failed."}>
                        <Button onClick={() => void refetch()}>Retry</Button>
                    </StatusRow>
                ) : storage ? (
                    <>
                        {storage.truncated ? (
                            <StatusRow
                                status="warning"
                                title="Storage scan stopped early"
                                details="Reached the scan limit, so artwork cache totals may be partial."
                            />
                        ) : null}
                        <StorageMetricRow
                            label="Database"
                            value={formatBytes(storage.database.totalBytes)}
                            details={dbDetails}
                        />
                        {storage.backups.partialCount > 0 ? (
                            <StatusRow
                                status="warning"
                                title={`Backups · ${formatBytes(storage.backups.bytes)}`}
                                details={backupDetails}
                            >
                                <Button onClick={() => navigate("/system/backups")}>Open backups</Button>
                            </StatusRow>
                        ) : (
                            <StorageMetricRow
                                label="Backups"
                                value={formatBytes(storage.backups.bytes)}
                                details={backupDetails}
                            >
                                <Button onClick={() => navigate("/system/backups")}>Open backups</Button>
                            </StorageMetricRow>
                        )}
                        <StorageMetricRow
                            label="Artwork cache (originals)"
                            value={formatBytes(storage.artwork.originals.bytes)}
                            details={`${formatCompactNumber(storage.artwork.originals.files)} cached source ${storage.artwork.originals.files === 1 ? "file" : "files"} in media-cover. Library folder covers are archival and not counted here.`}
                        />
                        <StorageMetricRow
                            label="Artwork cache (display proxies)"
                            value={formatBytes(storage.artwork.proxies.bytes)}
                            details={`${formatCompactNumber(storage.artwork.proxies.files)} resized preview ${storage.artwork.proxies.files === 1 ? "file" : "files"} (250/500 px). Disposable and regenerated on demand.`}
                        />
                    </>
                ) : null}
            </SettingsCard>
        </SettingsSection>
    );
}

const StatusPage = () => {
    const styles = useStyles();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { toast } = useToast();
    const [matchTarget, setMatchTarget] = useState<UnmatchedArtistTarget | null>(null);

    const ignoreMutation = useMutation({
        mutationFn: ({ provider, providerId }: { provider: string; providerId: string }) =>
            api.ignoreUnmatchedArtist(provider, providerId),
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: ["system-status"] });
        },
        onError: (error: unknown) => {
            toast({
                title: "Couldn’t ignore unmatched artist",
                description: error instanceof Error ? error.message : "Request failed.",
                variant: "destructive",
            });
        },
    });

    const {
        data: status,
        isLoading: statusLoading,
        error: statusError,
        refetch: refetchStatus,
    } = useQuery({
        queryKey: ["system-status"],
        queryFn: () => api.getSystemStatus(),
        refetchInterval: 60_000,
        refetchIntervalInBackground: false,
    });

    const {
        data: providersResponse,
        isLoading: providersLoading,
        error: providersError,
        refetch: refetchProviders,
    } = useQuery({
        queryKey: ["streaming-providers", "status-page"],
        queryFn: () => api.getStreamingProviders(),
        refetchInterval: 60_000,
        refetchIntervalInBackground: false,
    });
    const providerDiagnosticsQueries = useQueries({
        queries: (providersResponse?.providers ?? []).map((provider) => ({
            queryKey: ["provider-diagnostics", provider.id],
            queryFn: () => api.getProviderDiagnostics(provider.id),
            refetchInterval: 60_000,
            refetchIntervalInBackground: false,
            staleTime: 60_000,
        })),
    });

    const { data: catalogConfig } = useQuery({
        queryKey: ["catalogConfig"],
        queryFn: () => api.getCatalogConfig(),
        staleTime: 60_000,
    });

    const providers = providersResponse?.providers ?? [];
    const unmatched = status?.imports.unmatchedArtists ?? [];
    const unmatchedTotal = status?.imports.unmatchedArtistTotal ?? unmatched.length;

    return (
        <div className={styles.page}>
            <PageHeader title="System status" description={status?.version ? `Discogenius ${status.version}` : undefined} />
            {!status && statusLoading ? (
                <div className={styles.loading}>
                    <Spinner label="Loading status…" />
                </div>
            ) : !status ? (
                <ErrorState
                    title="Couldn’t load system status"
                    error={statusError}
                    minHeight="320px"
                    actions={(
                        <Button
                            appearance="primary"
                            onClick={() => void refetchStatus()}
                        >
                            Try again
                        </Button>
                    )}
                />
            ) : (
                <>
                    <HealthSection status={status} />
                    <LibraryStatCards />
                    <StorageSection />
                    {catalogConfig ? (
                        <SettingsSection id="metadata-source" title="Metadata source" description="Where artist, album and track metadata comes from.">
                            <SettingsCard>
                                <StatusRow
                                    status="info"
                                    title={catalogSourceLabel(catalogConfig.source)}
                                    details={catalogConfig.source === "musicbrainz" && catalogConfig.musicbrainz_host
                                        ? `Host: ${catalogConfig.musicbrainz_host}`
                                        : undefined}
                                >
                                    <Button onClick={() => navigate("/settings/metadata-source")}>Open settings</Button>
                                </StatusRow>
                            </SettingsCard>
                        </SettingsSection>
                    ) : null}
                    <SettingsSection id="providers" title="Streaming services" description="The services Discogenius downloads from.">
                        <SettingsCard>
                            {providersError ? (
                                <StatusRow status="error" title="Couldn’t load the services" details={providersError.message}>
                                    <Button onClick={() => void refetchProviders()}>Retry</Button>
                                </StatusRow>
                            ) : providersLoading ? (
                                <div className={styles.row}><Spinner size="tiny" label="Loading services…" /></div>
                            ) : providers.map((provider, index) => (
                                <ProviderRow key={provider.id} provider={provider} diagnostics={providerDiagnosticsQueries[index]?.data} />
                            ))}
                        </SettingsCard>
                    </SettingsSection>

                    {unmatchedTotal > 0 ? (
                        <SettingsSection
                            id="import-unmatched"
                            title="Artists without a match"
                            description="These artists you follow on a service were not found in MusicBrainz with certainty, so they are not followed yet. Pick the right artist, or ignore what isn't one, such as a karaoke channel."
                            actions={unmatchedTotal > unmatched.length ? <Badge appearance="tint" color="informative">{`${unmatched.length} of ${unmatchedTotal}`}</Badge> : undefined}
                        >
                            <SettingsCard>
                                {unmatched.map((artist) => (
                                    <StatusRow
                                        key={`${artist.provider}:${artist.providerId}`}
                                        status="warning"
                                        title={artist.name}
                                        details={`${formatSourceProviderLabel(artist.provider)} · ${artist.status === "ambiguous" ? "Several artists have this name" : "No artist found that is certain"}`}
                                    >
                                        <Button
                                            onClick={() => setMatchTarget({ provider: artist.provider, providerId: artist.providerId, name: artist.name })}
                                        >
                                            Find match
                                        </Button>
                                        <Button
                                            appearance="subtle"
                                            disabled={ignoreMutation.isPending}
                                            onClick={() => ignoreMutation.mutate({ provider: artist.provider, providerId: artist.providerId })}
                                        >
                                            Ignore
                                        </Button>
                                    </StatusRow>
                                ))}
                            </SettingsCard>
                        </SettingsSection>
                    ) : null}

                    <UnmatchedArtistMatchDialog
                        target={matchTarget}
                        onClose={() => setMatchTarget(null)}
                    />
                </>
            )}
        </div>
    );
};

export default StatusPage;
