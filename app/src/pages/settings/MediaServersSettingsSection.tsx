import { useRef, useState } from "react";
import {
    Accordion,
    AccordionHeader,
    AccordionItem,
    AccordionPanel,
    Badge,
    Button,
    Combobox,
    Field,
    MessageBar,
    MessageBarBody,
    Option,
    Spinner,
    Text,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
    MediaServer,
    MediaServerCheckContract,
    MediaServerComparisonContract,
    MediaServerComparisonReportContract,
    MediaServersConfigContract,
    MediaServersConfigUpdateContract,
} from "@contracts/config";
import { SavedField } from "@/components/settings/SavedField";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLabelWithHelp } from "@/components/settings/SettingsHelpPopover";
import { SettingsFields, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { ProviderMark } from "@/components/ui/ProviderMark";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ErrorState } from "@/components/ui/ContentState";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";

const QUERY_KEY = ["mediaServersConfig"];

const SERVERS = [
    {
        server: "plex",
        name: "Plex",
        urlPlaceholder: "http://192.168.1.10:32400",
        secret: "plex_token",
        secretConfigured: "plex_token_configured",
        secretLabel: "Token",
        videoHint: "No Plex library has this folder. To see the videos on the artist, choose it in Plex as the Global Music Videos folder.",
        secretHint: "In Plex Web, open a song's Get Info > View XML. The address ends with X-Plex-Token=.",
    },
    {
        server: "jellyfin",
        name: "Jellyfin",
        urlPlaceholder: "http://192.168.1.10:8096",
        secret: "jellyfin_api_key",
        secretConfigured: "jellyfin_api_key_configured",
        secretLabel: "API key",
        videoHint: "No Jellyfin library has this folder. Add it in Jellyfin as a Music Videos library.",
        secretHint: "In Jellyfin, open Dashboard > API Keys.",
    },
] as const;

const FOLDERS = [
    { key: "music", label: "Stereo" },
    { key: "spatial", label: "Dolby Atmos" },
    { key: "video", label: "Music videos" },
] as const;

const useStyles = makeStyles({
    folders: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalM },
    foldersHint: { color: tokens.colorNeutralForeground2 },
    combobox: { minWidth: 0 },
    test: { justifyItems: "start" },
    buttons: { display: "flex", flexWrap: "wrap", gap: tokens.spacingHorizontalS },
    comparison: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalXS },
    detailsPanel: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
        paddingTop: tokens.spacingVerticalXS,
    },
    detailsGroup: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXS,
    },
    detailsGroupHint: { color: tokens.colorNeutralForeground2 },
    detailsList: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXXS,
        margin: 0,
        padding: 0,
        listStyleType: "none",
    },
    detailsItem: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: tokens.spacingHorizontalS,
        rowGap: tokens.spacingVerticalXXS,
        paddingTop: tokens.spacingVerticalXXS,
        paddingBottom: tokens.spacingVerticalXXS,
        borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    detailsItemText: { overflowWrap: "anywhere" },
    detailsTruncated: { color: tokens.colorNeutralForeground3 },
    detailsError: {
        color: tokens.colorPaletteRedForeground1,
        overflowWrap: "anywhere",
    },
});

/** A folder of Discogenius as the server names it: chosen from the server's own folders, or typed. */
function FolderField({ label, value, check, folder, serverName, videoHint, onSave }: {
    label: string;
    value: string;
    check: MediaServerCheckContract | undefined;
    folder: MediaServerCheckContract["folders"][number] | undefined;
    serverName: string;
    videoHint: string;
    onSave: (value: string) => void;
}) {
    const styles = useStyles();
    const [draft, setDraft] = useState<string | null>(null);
    const save = (next: string) => {
        setDraft(null);
        if (next.trim() !== value) onSave(next.trim());
    };
    const isVideo = folder?.key === "video";
    const libraries = folder?.libraries.map((title) => `“${title}”`).join(" and ");
    return (
        <Field
            label={label}
            validationState={!folder ? "none" : libraries ? "success" : isVideo ? "none" : "warning"}
            validationMessage={!folder ? undefined
                : libraries ? `In ${libraries}.`
                    : isVideo ? videoHint : `No ${serverName} library has this folder, so nothing is updated for it.`}
        >
            <Combobox
                freeform
                className={styles.combobox}
                value={draft ?? value}
                selectedOptions={value ? [value] : []}
                placeholder={folder && !value ? folder.path : "Same as in Discogenius"}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => { if (draft !== null) save(draft); }}
                onOptionSelect={(_, data) => { if (data.optionValue) save(data.optionValue); }}
            >
                {check?.server_folders.map(({ library, path }) => (
                    <Option key={`${library}:${path}`} value={path} text={path}>{`${path} (${library})`}</Option>
                ))}
            </Combobox>
        </Field>
    );
}

function hasRepairableIssues(comparison: MediaServerComparisonContract | undefined): boolean {
    if (comparison?.status !== "done") return false;
    if (comparison.repairableCount !== undefined) return comparison.repairableCount > 0;
    if (comparison.report !== undefined) {
        return (comparison.report.splitTotal + comparison.report.misidentifiedTotal) > 0;
    }
    const message = comparison.message.trim();
    if (!message) return false;
    if (message.startsWith("Compared 0 albums.") || message.includes("Each has the right MusicBrainz ID and is shown once.")) {
        return false;
    }
    return true;
}

function hasComparisonDetails(report: MediaServerComparisonReportContract | undefined): boolean {
    if (!report) return false;
    return report.splitTotal > 0
        || report.misidentifiedTotal > 0
        || report.mixedTotal > 0
        || report.errorsTotal > 0
        || report.split.length > 0
        || report.misidentified.length > 0
        || report.mixed.length > 0
        || report.errors.length > 0;
}

function ComparisonDetailsAccordion({ report, name }: {
    report: MediaServerComparisonReportContract;
    name: string;
}) {
    const styles = useStyles();
    return (
        <Accordion collapsible>
            <AccordionItem value="details">
                <AccordionHeader size="small">View details</AccordionHeader>
                <AccordionPanel className={styles.detailsPanel}>
                    {report.splitTotal > 0 || report.split.length > 0 ? (
                        <div className={styles.detailsGroup}>
                            <Text size={200} weight="semibold">{`Shown more than once (${report.splitTotal})`}</Text>
                            <Text size={200} className={styles.detailsGroupHint}>
                                {`Duplicate entries in ${name} that Repair can merge.`}
                            </Text>
                            <ul className={styles.detailsList}>
                                {report.split.map((item, index) => (
                                    <li key={`${item.kind}:${item.title}:${index}`} className={styles.detailsItem}>
                                        <Badge appearance="outline" size="small">
                                            {item.kind === "artist" ? "Artist" : "Album"}
                                        </Badge>
                                        <Text size={200} className={styles.detailsItemText}>{item.title}</Text>
                                    </li>
                                ))}
                            </ul>
                            {report.splitTotal > report.split.length ? (
                                <Text size={100} className={styles.detailsTruncated}>
                                    {`Showing first ${report.split.length} of ${report.splitTotal} items.`}
                                </Text>
                            ) : null}
                        </div>
                    ) : null}

                    {report.misidentifiedTotal > 0 || report.misidentified.length > 0 ? (
                        <div className={styles.detailsGroup}>
                            <Text size={200} weight="semibold">{`Wrong or missing MusicBrainz ID (${report.misidentifiedTotal})`}</Text>
                            <Text size={200} className={styles.detailsGroupHint}>
                                {`Items in ${name} without the matching MusicBrainz ID that Repair can re-match.`}
                            </Text>
                            <ul className={styles.detailsList}>
                                {report.misidentified.map((item, index) => (
                                    <li key={`${item.kind}:${item.title}:${index}`} className={styles.detailsItem}>
                                        <Badge appearance="outline" size="small">
                                            {item.kind === "artist" ? "Artist" : "Album"}
                                        </Badge>
                                        <Text size={200} className={styles.detailsItemText}>{item.title}</Text>
                                    </li>
                                ))}
                            </ul>
                            {report.misidentifiedTotal > report.misidentified.length ? (
                                <Text size={100} className={styles.detailsTruncated}>
                                    {`Showing first ${report.misidentified.length} of ${report.misidentifiedTotal} items.`}
                                </Text>
                            ) : null}
                        </div>
                    ) : null}

                    {report.mixedTotal > 0 || report.mixed.length > 0 ? (
                        <div className={styles.detailsGroup}>
                            <Text size={200} weight="semibold">{`Mixed editions (${report.mixedTotal})`}</Text>
                            <MessageBar intent="warning" layout="multiline">
                                <MessageBarBody>
                                    {`These albums combine tracks from multiple editions into one ${name} album and cannot be repaired automatically. Split them manually in ${name}.`}
                                </MessageBarBody>
                            </MessageBar>
                            <ul className={styles.detailsList}>
                                {report.mixed.map((title, index) => (
                                    <li key={`${title}:${index}`} className={styles.detailsItem}>
                                        <Text size={200} className={styles.detailsItemText}>{title}</Text>
                                    </li>
                                ))}
                            </ul>
                            {report.mixedTotal > report.mixed.length ? (
                                <Text size={100} className={styles.detailsTruncated}>
                                    {`Showing first ${report.mixed.length} of ${report.mixedTotal} items.`}
                                </Text>
                            ) : null}
                        </div>
                    ) : null}

                    {report.errorsTotal > 0 || report.errors.length > 0 ? (
                        <div className={styles.detailsGroup}>
                            <Text size={200} weight="semibold">{`Repair errors (${report.errorsTotal})`}</Text>
                            <ul className={styles.detailsList}>
                                {report.errors.map((error, index) => (
                                    <li key={`${error}:${index}`} className={styles.detailsItem}>
                                        <Text size={200} className={styles.detailsError}>{error}</Text>
                                    </li>
                                ))}
                            </ul>
                            {report.errorsTotal > report.errors.length ? (
                                <Text size={100} className={styles.detailsTruncated}>
                                    {`Showing first ${report.errors.length} of ${report.errorsTotal} errors.`}
                                </Text>
                            ) : null}
                        </div>
                    ) : null}
                </AccordionPanel>
            </AccordionItem>
        </Accordion>
    );
}

/** Whether the server shows each album once and as the right one, judged by the files it shows. */
function ComparisonField({ server, name, ready }: { server: MediaServer; name: string; ready: boolean }) {
    const styles = useStyles();
    const queryClient = useQueryClient();
    const [confirmRepairOpen, setConfirmRepairOpen] = useState(false);
    const queryKey = ["mediaServerComparison", server];
    const { data: last } = useQuery({
        queryKey,
        queryFn: () => api.getMediaServerComparison(server),
        refetchInterval: (query) => query.state.data?.status === "running" ? 2_000 : false,
    });
    const start = useMutation({
        mutationFn: (fix: boolean) => api.compareMediaServer(server, fix),
        onSuccess: (comparison) => queryClient.setQueryData(queryKey, comparison),
    });
    const running = start.isPending || last?.status === "running";
    const showRepair = hasRepairableIssues(last);
    const repairableCount = last?.repairableCount
        ?? (last?.report ? last.report.splitTotal + last.report.misidentifiedTotal : undefined);
    const report = last?.status === "done" && hasComparisonDetails(last.report) ? last.report : undefined;
    return (
        <>
            <div className={styles.comparison}>
                <Field
                    label={(
                        <SettingsLabelWithHelp label={`Albums in ${name}`} helpLabel={`About ${name} compare and repair`}>
                            <Text size={200} weight="semibold">{`Compare and repair in ${name}`}</Text>
                            <Text size={200}>
                                Compare checks albums by MusicBrainz ID and never modifies {name}.
                                Repair only appears after a completed comparison finds issues so you can review duplicates before fixing them.
                            </Text>
                        </SettingsLabelWithHelp>
                    )}
                    validationState={start.isError || last?.status === "failed" ? "error" : "none"}
                    validationMessage={start.isError ? "The comparison could not be started." : last?.message}
                >
                    <div className={styles.buttons}>
                        <Button
                            disabledFocusable={!ready || running}
                            icon={running ? <Spinner size="tiny" /> : undefined}
                            onClick={() => start.mutate(false)}
                        >
                            Compare
                        </Button>
                        {showRepair ? (
                            <Button disabledFocusable={!ready || running} onClick={() => setConfirmRepairOpen(true)}>
                                {`Repair in ${name}`}
                            </Button>
                        ) : null}
                    </div>
                </Field>
                {report ? <ComparisonDetailsAccordion report={report} name={name} /> : null}
            </div>
            <ConfirmDialog
                open={confirmRepairOpen}
                busy={start.isPending}
                title={`Repair albums in ${name}?`}
                confirm={{ children: "Repair" }}
                onCancel={() => setConfirmRepairOpen(false)}
                onConfirm={() => {
                    setConfirmRepairOpen(false);
                    start.mutate(true);
                }}
            >
                {repairableCount !== undefined
                    ? `This modifies ${name} to repair ${repairableCount} ${repairableCount === 1 ? "issue" : "issues"} by merging split artists or albums and updating MusicBrainz matches on the server.`
                    : `This modifies ${name} by merging split artists or albums and updating MusicBrainz matches on the server.`}
            </ConfirmDialog>
        </>
    );
}

/** Sync followed playlists to the media server on demand. */
function PlaylistSyncField({ server, name, ready }: { server: MediaServer; name: string; ready: boolean }) {
    const styles = useStyles();
    const queryClient = useQueryClient();
    const queryKey = ["mediaServerPlaylistSync", server];
    const { data: last } = useQuery({
        queryKey,
        queryFn: () => api.getMediaServerPlaylistSync(server),
        refetchInterval: (query) => query.state.data?.status === "running" ? 2_000 : false,
    });
    const start = useMutation({
        mutationFn: () => api.syncMediaServerPlaylists(server),
        onSuccess: (syncStatus) => queryClient.setQueryData(queryKey, syncStatus),
    });
    const running = start.isPending || last?.status === "running";
    return (
        <Field
            label={(
                <SettingsLabelWithHelp label={`Playlists in ${name}`} helpLabel={`About ${name} playlist sync`}>
                    <Text size={200} weight="semibold">{`Playlist sync in ${name}`}</Text>
                    <Text size={200}>
                        Sync playlists creates and updates Discogenius-managed playlists in {name} from your followed playlists without modifying user-created playlists.
                    </Text>
                </SettingsLabelWithHelp>
            )}
            validationState={start.isError || last?.status === "failed" ? "error" : "none"}
            validationMessage={start.isError ? "The playlist sync could not be started." : (last?.message || undefined)}
        >
            <div className={styles.buttons}>
                <Button
                    disabledFocusable={!ready || running}
                    icon={running ? <Spinner size="tiny" /> : undefined}
                    onClick={() => start.mutate()}
                >
                    Sync playlists
                </Button>
            </div>
        </Field>
    );
}

function MediaServerCard({ definition, config, onSave }: {
    definition: typeof SERVERS[number];
    config: MediaServersConfigContract;
    onSave: (updates: MediaServersConfigUpdateContract) => Promise<void>;
}) {
    const styles = useStyles();
    const { server, name } = definition;
    const enabled = config[`${server}_enabled`];
    const ready = Boolean(config[`${server}_url`] && config[definition.secretConfigured]);
    const check = useQuery({
        queryKey: ["mediaServerCheck", server],
        queryFn: () => api.testMediaServer(server),
        enabled: false,
        retry: false,
    });
    const saving = useRef<Promise<void>>();
    const save = async (updates: MediaServersConfigUpdateContract) => {
        saving.current = onSave(updates);
        await saving.current;
        if (check.isFetched) void check.refetch();
    };
    // Clicking the button also leaves, and so saves, the field someone was typing in.
    const test = async () => {
        await saving.current;
        await check.refetch();
    };

    return (
        <SettingsCard>
            <SettingsToggle
                icon={<ProviderMark provider={server} size={28} />}
                title={`Update ${name}`}
                description={`Notifies ${name} within a minute about changed folders and syncs followed playlists via its API.`}
                checked={enabled}
                onChange={(checked) => void save({ [`${server}_enabled`]: checked })}
            />
            {enabled ? (
                <SettingsFields>
                    <SavedField
                        label="Address"
                        value={config[`${server}_url`]}
                        placeholder={definition.urlPlaceholder}
                        onSave={(value) => void save({ [`${server}_url`]: value })}
                    />
                    <SavedField
                        secret
                        label={definition.secretLabel}
                        hint={definition.secretHint}
                        value=""
                        placeholder={config[definition.secretConfigured] ? "Saved. Type to replace it" : undefined}
                        onSave={(value) => void save({ [definition.secret]: value })}
                    />
                    <Field
                        className={styles.test}
                        validationState={check.isError ? "error" : check.data ? (check.data.status === "ok" ? "success" : check.data.status) : "none"}
                        validationMessage={check.isError ? "The connection could not be tested." : check.data?.message}
                    >
                        <Button
                            disabledFocusable={!ready || check.isFetching}
                            icon={check.isFetching ? <Spinner size="tiny" /> : undefined}
                            onClick={() => void test()}
                        >
                            Test connection
                        </Button>
                    </Field>
                    <div className={styles.folders} role="group" aria-label={`Folders in ${name}`}>
                        <Text size={200} className={styles.foldersHint}>
                            Your libraries can be together in one {name} library or each in their own. Only fill in a
                            folder that {name} knows by another name.
                        </Text>
                        {FOLDERS.map(({ key, label }) => (
                            <FolderField
                                key={key}
                                label={label}
                                value={config[`${server}_${key}_path`]}
                                check={check.data}
                                folder={check.data?.folders.find((folder) => folder.key === key)}
                                serverName={name}
                                videoHint={definition.videoHint}
                                onSave={(value) => void save({ [`${server}_${key}_path`]: value })}
                            />
                        ))}
                    </div>
                    <ComparisonField server={server} name={name} ready={ready} />
                    <PlaylistSyncField server={server} name={name} ready={ready} />
                </SettingsFields>
            ) : null}
        </SettingsCard>
    );
}

export function MediaServersSettingsSection() {
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const { data: config, isError, refetch } = useQuery({ queryKey: QUERY_KEY, queryFn: () => api.getMediaServersConfig() });

    const save = async (updates: MediaServersConfigUpdateContract) => {
        queryClient.setQueryData<MediaServersConfigContract>(QUERY_KEY, (current) => current && {
            ...current,
            ...Object.fromEntries(Object.entries(updates).filter(([key]) => key in current)),
            ...Object.fromEntries(SERVERS.filter(({ secret }) => updates[secret]).map((server) => [server.secretConfigured, true])),
        });
        try {
            await api.updateMediaServersConfig(updates);
        } catch (error) {
            toast({
                title: "Media server settings not saved",
                description: error instanceof Error ? error.message : undefined,
                variant: "destructive",
            });
        }
        await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    };

    return (
        <SettingsSection
            id="media-servers"
            title="Media servers"
            description="Let the app you listen with know about new and changed music."
        >
            {isError ? (
                <ErrorState title="Media server settings unavailable" actions={<Button onClick={() => void refetch()}>Retry</Button>} />
            ) : config ? SERVERS.map((definition) => (
                <MediaServerCard key={definition.server} definition={definition} config={config} onSave={save} />
            )) : null}
        </SettingsSection>
    );
}
