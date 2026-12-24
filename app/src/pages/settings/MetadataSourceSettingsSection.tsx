import { useState } from "react";
import { Button, Field, Input, Spinner, makeStyles } from "@fluentui/react-components";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsChoices, SettingsFields, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useConfigQuery } from "@/hooks/useConfigQuery";
import { useUserSettings } from "@/hooks/useUserSettings";
import { api } from "@/services/api";

const SOURCES = [
    { value: "servarr", label: "Online catalog", description: "Works right away. Some releases match less precisely." },
    { value: "musicbrainz", label: "MusicBrainz (local)", description: "Your own MusicBrainz mirror. More detail and better matches." },
] as const;

type ConnectionTest = { status: "idle" | "testing" | "ok" | "error"; message?: string };

const useStyles = makeStyles({ test: { alignSelf: "flex-start" } });

export function MetadataSourceSettingsSection() {
    const styles = useStyles();
    const { query, metadataSettings, updateMetadataSettings } = useUserSettings();
    const catalog = useConfigQuery({
        queryKey: ["catalogConfig"],
        load: () => api.getCatalogConfig(),
        save: (updates) => api.updateCatalogConfig(updates),
        errorTitle: "Couldn't change the metadata source",
    });
    const [typedHost, setTypedHost] = useState<string | null>(null);
    const host = typedHost ?? catalog.data?.musicbrainz_host ?? "";
    const [test, setTest] = useState<ConnectionTest>({ status: "idle" });

    const testConnection = async () => {
        setTest({ status: "testing" });
        try {
            const result = await api.testCatalogConnection(host);
            setTest({ status: result.ok ? "ok" : "error", message: result.message });
        } catch (error) {
            setTest({ status: "error", message: error instanceof Error ? error.message : "Connection test failed" });
        }
    };

    return (
        <SettingsSection id="metadata-source" title="Metadata source" description="Where the details of artists, albums and songs come from.">
            <SettingsLoaded queries={[query, catalog]}>
                {() => (
                    <>
                        <SettingsCard>
                            <SettingsChoices
                                label="Metadata source"
                                value={catalog.data?.source ?? "servarr"}
                                options={SOURCES}
                                onChange={(source) => {
                                    setTest({ status: "idle" });
                                    void catalog.update({ source });
                                }}
                            />
                            {catalog.data?.source === "musicbrainz" ? (
                                <SettingsFields>
                                    <Field
                                        label="MusicBrainz host"
                                        hint="The name or IP address of the computer that runs musicbrainz-docker. Not localhost when Discogenius runs in Docker itself. It uses ports 5432 and 5000."
                                        validationState={test.status === "ok" ? "success" : test.status === "error" ? "error" : "none"}
                                        validationMessage={test.message}
                                    >
                                        <Input
                                            value={host}
                                            placeholder="192.168.1.100"
                                            onChange={(_, data) => {
                                                setTest({ status: "idle" });
                                                setTypedHost(data.value);
                                            }}
                                            onBlur={() => {
                                                if (typedHost !== null) void catalog.update({ musicbrainz_host: typedHost });
                                                setTypedHost(null);
                                            }}
                                        />
                                    </Field>
                                    <Button
                                        className={styles.test}
                                        disabledFocusable={test.status === "testing" || !host}
                                        icon={test.status === "testing" ? <Spinner size="tiny" /> : undefined}
                                        onClick={() => void testConnection()}
                                    >
                                        Test connection
                                    </Button>
                                </SettingsFields>
                            ) : null}
                        </SettingsCard>
                        <SettingsCard>
                            <SettingsToggle
                                title="ListenBrainz"
                                description="New and popular music on Discover, and sorting by popularity. ListenBrainz receives the MusicBrainz ids of the artists you follow and their albums."
                                checked={metadataSettings?.enable_discovery !== false}
                                onChange={(enable_discovery) => void updateMetadataSettings({ enable_discovery })}
                            />
                        </SettingsCard>
                    </>
                )}
            </SettingsLoaded>
        </SettingsSection>
    );
}
