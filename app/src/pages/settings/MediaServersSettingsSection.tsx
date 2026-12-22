import { useRef, useState } from "react";
import {
    Button,
    Field,
    Input,
    Select,
    Spinner,
    Switch,
    Text,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MediaServersConfigContract, MediaServersConfigUpdateContract } from "@contracts/config";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsSection } from "@/components/settings/SettingsSection";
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
        secretHint: "In Plex Web, open a song's Get Info > View XML. The address ends with X-Plex-Token=.",
    },
    {
        server: "jellyfin",
        name: "Jellyfin",
        urlPlaceholder: "http://192.168.1.10:8096",
        secret: "jellyfin_api_key",
        secretConfigured: "jellyfin_api_key_configured",
        secretLabel: "API key",
        secretHint: "In Jellyfin, open Dashboard > API Keys.",
    },
] as const;

const useStyles = makeStyles({
    section: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalS, width: "100%", minWidth: 0 },
    enable: { width: "100%", justifyContent: "space-between" },
    description: { display: "block", color: tokens.colorNeutralForeground2 },
    fields: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
        padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM} ${tokens.spacingVerticalM}`,
        borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    folders: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
        alignItems: "start",
        gap: tokens.spacingHorizontalM,
    },
    test: { justifyItems: "start" },
});

/** Saves when the user leaves the field, and only when it changed. */
function SavedField({ label, hint, value, placeholder, secret, onSave }: {
    label: string;
    hint?: string;
    value: string;
    placeholder?: string;
    secret?: boolean;
    onSave: (value: string) => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    return (
        <Field label={label} hint={hint}>
            <Input
                type={secret ? "password" : "text"}
                autoComplete="off"
                value={draft ?? value}
                placeholder={placeholder}
                onChange={(_, data) => setDraft(data.value)}
                onBlur={() => {
                    if (draft !== null && draft.trim() !== value) onSave(draft.trim());
                    setDraft(null);
                }}
            />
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
    const libraries = check.data?.libraries ?? [];
    const sectionId = config.plex_music_section_id;

    return (
        <SettingsCard>
            <Switch
                className={styles.enable}
                labelPosition="before"
                checked={enabled}
                onChange={(_, data) => void save({ [`${server}_enabled`]: data.checked })}
                label={(
                    <>
                        <Text weight="semibold">Update {name}</Text>
                        <Text size={200} className={styles.description}>
                            {name} scans the folder of an album as soon as Discogenius imports, renames or retags it.
                        </Text>
                    </>
                )}
            />
            {enabled ? (
                <div className={styles.fields}>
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
                    {server === "plex" && (libraries.length > 1 || sectionId) ? (
                        <Field label="Music library">
                            <Select value={sectionId} onChange={(_, data) => void save({ plex_music_section_id: data.value })}>
                                <option value="">All music libraries</option>
                                {libraries.map((library) => <option key={library.id} value={library.id}>{library.title}</option>)}
                                {sectionId && !libraries.some((library) => library.id === sectionId)
                                    ? <option value={sectionId}>Library {sectionId}</option> : null}
                            </Select>
                        </Field>
                    ) : null}
                    <div className={styles.folders}>
                        <SavedField
                            label="Folder in Discogenius"
                            hint={`Only needed when ${name} uses another path for the same folder.`}
                            value={config[`${server}_path_from`]}
                            placeholder="/library"
                            onSave={(value) => void save({ [`${server}_path_from`]: value })}
                        />
                        <SavedField
                            label={`The same folder in ${name}`}
                            value={config[`${server}_path_to`]}
                            placeholder="/data"
                            onSave={(value) => void save({ [`${server}_path_to`]: value })}
                        />
                    </div>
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
                </div>
            ) : null}
        </SettingsCard>
    );
}

export function MediaServersSettingsSection() {
    const styles = useStyles();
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
            title="Media Servers"
            description="Let the app you listen with know about new and changed music."
            className={styles.section}
        >
            {isError ? (
                <ErrorState title="Media server settings unavailable" actions={<Button onClick={() => void refetch()}>Retry</Button>} />
            ) : config ? SERVERS.map((definition) => (
                <MediaServerCard key={definition.server} definition={definition} config={config} onSave={save} />
            )) : null}
        </SettingsSection>
    );
}
