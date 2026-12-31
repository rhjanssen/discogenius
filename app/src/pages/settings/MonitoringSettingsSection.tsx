import { useState } from "react";
import { Button, Link, SpinButton, Spinner, makeStyles, useId } from "@fluentui/react-components";
import { ArrowSync20Regular } from "@fluentui/react-icons";
import { SavedField } from "@/components/settings/SavedField";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsFields, SettingsGroup, SettingsRow, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useConfigQuery } from "@/hooks/useConfigQuery";
import { useQueuedAction } from "@/hooks/useQueuedAction";
import { useUserSettings } from "@/hooks/useUserSettings";
import { api } from "@/services/api";
import { StrayFilesDialog } from "./StrayFilesDialog";
import { UnmonitoredFilesDialog } from "./UnmonitoredFilesDialog";

const useStyles = makeStyles({ days: { width: "96px" } });

const DEFAULT_RECYCLE_BIN_DAYS = 14;

export function MonitoringSettingsSection() {
    const styles = useStyles();
    const { query, qualitySettings, updateQualitySettings } = useUserSettings();
    const monitoring = useConfigQuery({
        queryKey: ["monitoringConfig"],
        load: async () => (await api.getMonitoringStatus()).config,
        save: (updates) => api.updateMonitoringConfig(updates),
        errorTitle: "Couldn't save monitoring settings",
    });
    const config = monitoring.data;
    const keepDays = config?.recycleBinDays ?? 0;
    const recycleBinEnabled = keepDays > 0;
    const recycleBinPath = config?.recycleBinPath ?? "";
    const check = useQueuedAction({
        queued: { title: "Check queued", description: "Follow it under Tasks." },
        failed: "Couldn't start the check",
    });
    const checking = check.running || Boolean(config?.checkInProgress);
    const [unmonitoredFiles, setUnmonitoredFiles] = useState<"look" | "turn-on" | null>(null);
    const [strayFilesOpen, setStrayFilesOpen] = useState(false);
    const recycleBinDaysId = useId("recycle-bin-days-");

    return (
        <SettingsSection
            id="monitoring"
            title="Monitoring"
            description="Checks for new music by itself, and cleans up what you no longer keep."
        >
            <SettingsLoaded queries={[query, monitoring]}>
                {() => (
                    <>
                        <SettingsGroup title="New music">
                            <SettingsCard>
                                <SettingsToggle
                                    title="Automatic monitoring"
                                    description="Looks regularly for new releases of the artists you follow."
                                    checked={config?.enabled === true}
                                    onChange={(enabled) => void monitoring.update({ enabled })}
                                />
                                <SettingsToggle
                                    title="Upgrade existing files"
                                    description="Check Upgrades gradually downloads higher-quality copies from connected services up to your quality setting, or replaces files that hold the wrong music. Folder scans never do this."
                                    checked={qualitySettings?.upgrade_existing_files === true}
                                    onChange={(upgrade_existing_files) => void updateQualitySettings({ upgrade_existing_files })}
                                />
                                <SettingsToggle
                                    title="Follow newly found artists"
                                    description="When a scan of your folders finds music of an artist you don't follow yet, follow them and add the rest of their music. Off only adds the files it found."
                                    checked={config?.monitorNewArtists === true}
                                    onChange={(monitorNewArtists) => void monitoring.update({ monitorNewArtists })}
                                />
                                <SettingsRow title="Check now" description="Reconciles your folders and sidecars and checks for new releases, without waiting for the schedule. Does not rewrite tags or download quality upgrades.">
                                    <Button
                                        icon={checking ? <Spinner size="tiny" /> : <ArrowSync20Regular />}
                                        disabledFocusable={checking}
                                        onClick={() => void check.run(() => api.triggerAllMonitoring()).then(() => monitoring.refetch())}
                                    >
                                        {checking ? "Checking…" : "Check now"}
                                    </Button>
                                </SettingsRow>
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Clean-up">
                            <SettingsCard>
                                <SettingsToggle
                                    title="Remove unmonitored files"
                                    description={(
                                        <>
                                            Unmonitor an album, and its files go at once. When Discogenius itself drops an album as a
                                            duplicate, a file goes only once the same recording is on an album it keeps. Unmonitoring an
                                            artist removes nothing: what you have stays, only new music stops.{" "}
                                            <Link
                                                inline
                                                aria-label="Show unmonitored files that would be removed"
                                                onClick={() => setUnmonitoredFiles("look")}
                                            >
                                                Show what would be removed
                                            </Link>
                                        </>
                                    )}
                                    checked={config?.removeUnmonitoredFiles === true}
                                    onChange={(checked) => {
                                        if (checked) setUnmonitoredFiles("turn-on");
                                        else void monitoring.update({ removeUnmonitoredFiles: false });
                                    }}
                                />
                                <SettingsToggle
                                    title="Remove stray files after a folder scan"
                                    description={(
                                        <>
                                            Deletes leftovers such as old artwork and text files that belong to nothing. Never music or videos.{" "}
                                            <Link
                                                inline
                                                aria-label="Show stray files that would be removed"
                                                onClick={() => setStrayFilesOpen(true)}
                                            >
                                                Show what would be removed
                                            </Link>
                                        </>
                                    )}
                                    checked={config?.removeStrayFiles === true}
                                    onChange={(removeStrayFiles) => void monitoring.update({ removeStrayFiles })}
                                />
                                <SettingsToggle
                                    title="Use recycle bin"
                                    description={recycleBinEnabled
                                        ? "Deleted and replaced files move to the recycle bin before they are permanently deleted."
                                        : "Deleted and replaced files are permanently deleted at once."}
                                    checked={recycleBinEnabled}
                                    onChange={(enabled) => void monitoring.update({ recycleBinDays: enabled ? DEFAULT_RECYCLE_BIN_DAYS : 0 })}
                                />
                                {recycleBinEnabled ? (
                                    <>
                                        <SettingsRow
                                            title="Recycle bin cleanup (days)"
                                            description="Days to keep deleted and replaced files before removing them permanently."
                                            htmlFor={recycleBinDaysId}
                                        >
                                            <SpinButton
                                                id={recycleBinDaysId}
                                                name="recycleBinDays"
                                                className={styles.days}
                                                min={1}
                                                max={365}
                                                value={keepDays}
                                                onChange={(_, data) => {
                                                    const next = data.value ?? Number(data.displayValue?.trim() || NaN);
                                                    if (Number.isInteger(next) && next >= 1 && next <= 365) void monitoring.update({ recycleBinDays: next });
                                                }}
                                            />
                                        </SettingsRow>
                                        <SettingsFields>
                                            <SavedField
                                                label="Recycle bin folder"
                                                hint="Leave empty to use .discogenius-recycle inside each library for instant moves."
                                                value={recycleBinPath}
                                                placeholder=".discogenius-recycle inside each library"
                                                onSave={(next) => void monitoring.update({ recycleBinPath: next })}
                                            />
                                        </SettingsFields>
                                    </>
                                ) : null}
                            </SettingsCard>
                            <UnmonitoredFilesDialog
                                open={unmonitoredFiles !== null}
                                keepDays={keepDays}
                                onClose={() => setUnmonitoredFiles(null)}
                                onTurnOn={unmonitoredFiles === "turn-on"
                                    ? () => void monitoring.update({ removeUnmonitoredFiles: true })
                                    : undefined}
                            />
                            <StrayFilesDialog open={strayFilesOpen} onClose={() => setStrayFilesOpen(false)} />
                        </SettingsGroup>
                    </>
                )}
            </SettingsLoaded>
        </SettingsSection>
    );
}
