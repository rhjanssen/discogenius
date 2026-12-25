import { useState } from "react";
import { Button, Link, SpinButton, Spinner, makeStyles } from "@fluentui/react-components";
import { ArrowSync20Regular } from "@fluentui/react-icons";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsGroup, SettingsRow, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useConfigQuery } from "@/hooks/useConfigQuery";
import { useQueuedAction } from "@/hooks/useQueuedAction";
import { useUserSettings } from "@/hooks/useUserSettings";
import { api } from "@/services/api";
import { StrayFilesDialog } from "./StrayFilesDialog";
import { UnmonitoredFilesDialog } from "./UnmonitoredFilesDialog";

const useStyles = makeStyles({ days: { width: "96px" } });

/** Files that Discogenius removes by itself can always be brought back, unless you choose otherwise. */
const KEEP_DAYS_WHEN_REMOVING = 30;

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
    const check = useQueuedAction({
        queued: { title: "Check queued", description: "Follow it under Tasks." },
        failed: "Couldn't start the check",
    });
    const checking = check.running || Boolean(config?.checkInProgress);
    const [unmonitoredFiles, setUnmonitoredFiles] = useState<"look" | "turn-on" | null>(null);
    const [strayFilesOpen, setStrayFilesOpen] = useState(false);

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
                                    description="Gradually downloads files again when a service has them in a better quality, up to your quality setting, or when the file turns out to hold other music."
                                    checked={qualitySettings?.upgrade_existing_files === true}
                                    onChange={(upgrade_existing_files) => void updateQualitySettings({ upgrade_existing_files })}
                                />
                                <SettingsToggle
                                    title="Follow newly found artists"
                                    description="When a folder scan finds an artist you don't follow yet, follow them and complete their library."
                                    checked={config?.monitorNewArtists === true}
                                    onChange={(monitorNewArtists) => void monitoring.update({ monitorNewArtists })}
                                />
                                <SettingsRow title="Check now" description="Scans your folders and looks for new releases, without waiting for the schedule.">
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
                                            Deletes the files of an album when you stop keeping it. When Discogenius drops an album as a
                                            duplicate, a file goes only once the same recording is on an album it keeps.{" "}
                                            <Link inline onClick={() => setUnmonitoredFiles("look")}>Show what would be removed</Link>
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
                                            <Link inline onClick={() => setStrayFilesOpen(true)}>Show what would be removed</Link>
                                        </>
                                    )}
                                    checked={config?.removeStrayFiles === true}
                                    onChange={(removeStrayFiles) => void monitoring.update({ removeStrayFiles })}
                                />
                                <SettingsRow
                                    title="Days to keep deleted files"
                                    description="Deleted and replaced files first go to the folder .discogenius-recycle in the same library. With 0 they are gone at once."
                                >
                                    <SpinButton
                                        className={styles.days}
                                        aria-label="Days to keep deleted files"
                                        min={0}
                                        max={365}
                                        value={keepDays}
                                        onChange={(_, data) => {
                                            const next = data.value ?? Number(data.displayValue?.trim() || NaN);
                                            if (Number.isInteger(next) && next >= 0 && next <= 365) void monitoring.update({ recycleBinDays: next });
                                        }}
                                    />
                                </SettingsRow>
                            </SettingsCard>
                            <UnmonitoredFilesDialog
                                open={unmonitoredFiles !== null}
                                keepDays={keepDays || (unmonitoredFiles === "turn-on" ? KEEP_DAYS_WHEN_REMOVING : 0)}
                                onClose={() => setUnmonitoredFiles(null)}
                                onTurnOn={unmonitoredFiles === "turn-on"
                                    ? () => void monitoring.update({ removeUnmonitoredFiles: true, recycleBinDays: keepDays || KEEP_DAYS_WHEN_REMOVING })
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
