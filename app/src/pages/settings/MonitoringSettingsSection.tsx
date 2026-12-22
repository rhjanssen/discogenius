import {
    Button,
    Link,
    SpinButton,
    Spinner,
    Switch,
    Text,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import {
    ArrowSync24Regular,
    ArrowSync24Filled,
    bundleIcon,
} from "@fluentui/react-icons";
import { useState, type ReactNode } from "react";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsSection } from "@/components/settings/SettingsSection";
import type { MonitoringConfigContract } from "@contracts/config";
import { StrayFilesDialog } from "./StrayFilesDialog";

const ArrowSync24 = bundleIcon(ArrowSync24Filled, ArrowSync24Regular);

const MEDIA = { mobile: "@media (max-width: 640px)" };

const useStyles = makeStyles({
    section: {
        display: "flex",
        width: "100%",
        minWidth: 0,
        flexDirection: "column",
        gap: tokens.spacingVerticalS,
    },
    row: {
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "space-between",
        flexWrap: "wrap",
        columnGap: tokens.spacingHorizontalM,
        rowGap: tokens.spacingVerticalXS,
        padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
        borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
        "&:last-child": { borderBottom: "none" },
        [MEDIA.mobile]: {
            padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS}`,
        },
    },
    rowContent: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXXS,
        flex: 1,
        minWidth: 0,
        paddingTop: tokens.spacingVerticalXXS,
    },
    rowControl: {
        display: "flex",
        alignItems: "center",
        flexShrink: 0,
        minHeight: "32px",
        paddingTop: tokens.spacingVerticalXXS,
    },
    daysInput: { width: "96px" },
    actionRow: {
        display: "flex",
        padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
        [MEDIA.mobile]: {
            padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS}`,
        },
    },
    fullWidthButton: {
        width: "100%",
        justifyContent: "center",
        minHeight: "36px",
        [MEDIA.mobile]: { minHeight: "40px" },
    },
    mutedText: { color: tokens.colorNeutralForeground2 },
});

export interface MonitoringSettingsSectionProps {
    monitoringConfig: MonitoringConfigContract | null;
    upgradeExistingFiles: boolean;
    isScanInProgress: boolean;
    onUpdateMonitoring: (updates: Partial<MonitoringConfigContract>) => void | Promise<void>;
    onUpgradeExistingFilesChange: (checked: boolean) => void | Promise<void>;
    onRunNow: () => void | Promise<void>;
}

export const MonitoringSettingsSection = ({
    monitoringConfig,
    upgradeExistingFiles,
    isScanInProgress,
    onUpdateMonitoring,
    onUpgradeExistingFilesChange,
    onRunNow,
}: MonitoringSettingsSectionProps) => {
    const styles = useStyles();
    const [strayFilesOpen, setStrayFilesOpen] = useState(false);

    const renderToggleRow = (options: {
        title: string;
        description: ReactNode;
        checked: boolean;
        onChange: (checked: boolean) => void;
    }) => (
        <div className={styles.row}>
            <div className={styles.rowContent}>
                <Text weight="semibold">{options.title}</Text>
                <Text size={200} className={styles.mutedText}>{options.description}</Text>
            </div>
            <div className={styles.rowControl}>
                <Switch aria-label={options.title} checked={options.checked} onChange={(_, data) => options.onChange(data.checked)} />
            </div>
        </div>
    );

    return (
        <SettingsSection
            id="monitoring"
            title="Monitoring"
            description="Automatic checks for new music, quality upgrades, and library cleanup."
            className={styles.section}
        >
            <SettingsCard>
                {renderToggleRow({
                    title: "Automatic monitoring",
                    description: "Periodically look for new releases from monitored artists.",
                    checked: monitoringConfig?.enabled || false,
                    onChange: (checked) => void onUpdateMonitoring({ enabled: checked }),
                })}
                {renderToggleRow({
                    title: "Upgrade existing files",
                    description: "Gradually re-download files below the audio or video quality setting, judged by the quality providers actually delivered. Files above a lowered setting are always converted down to it.",
                    checked: upgradeExistingFiles,
                    onChange: (checked) => void onUpgradeExistingFilesChange(checked),
                })}
                {renderToggleRow({
                    title: "Monitor newly found artists",
                    description: "When a folder scan finds a new artist, monitor them and fill their library.",
                    checked: monitoringConfig?.monitorNewArtists ?? false,
                    onChange: (checked) => void onUpdateMonitoring({ monitorNewArtists: checked }),
                })}
                {renderToggleRow({
                    title: "Remove unmonitored files",
                    description: "When you stop monitoring an album, its files are deleted right away. When curation stops monitoring an album, a file is deleted only once the same recording is already in a monitored edition.",
                    checked: monitoringConfig?.removeUnmonitoredFiles || false,
                    onChange: (checked) => void onUpdateMonitoring({ removeUnmonitoredFiles: checked }),
                })}
                <div className={styles.row}>
                    <div className={styles.rowContent}>
                        <Text weight="semibold">Days to keep deleted files</Text>
                        <Text size={200} className={styles.mutedText}>
                            Files you delete, and files replaced by a better version, first go to the
                            folder .discogenius-recycle in the same library. With 0 they are deleted at once,
                            and housekeeping empties the folder.
                        </Text>
                    </div>
                    <div className={styles.rowControl}>
                        <SpinButton
                            className={styles.daysInput}
                            aria-label="Days to keep deleted files"
                            min={0}
                            max={365}
                            value={monitoringConfig?.recycleBinDays ?? 0}
                            onChange={(_, data) => {
                                const next = data.value ?? Number(data.displayValue?.trim() || NaN);
                                if (Number.isInteger(next) && next >= 0 && next <= 365) void onUpdateMonitoring({ recycleBinDays: next });
                            }}
                        />
                    </div>
                </div>
                {renderToggleRow({
                    title: "Remove stray files after a folder scan",
                    description: (
                        <>
                            Delete leftovers that no library item uses, such as old artwork and text files. Music and videos
                            are never deleted by this.{" "}
                            <Link inline onClick={() => setStrayFilesOpen(true)}>Show what would be removed</Link>
                        </>
                    ),
                    checked: monitoringConfig?.removeStrayFiles || false,
                    onChange: (checked) => void onUpdateMonitoring({ removeStrayFiles: checked }),
                })}
                <StrayFilesDialog open={strayFilesOpen} onClose={() => setStrayFilesOpen(false)} />
                <div className={styles.actionRow}>
                    <Button
                        appearance="outline"
                        className={styles.fullWidthButton}
                        icon={isScanInProgress ? <Spinner size="tiny" /> : <ArrowSync24 />}
                        onClick={() => void onRunNow()}
                        disabled={isScanInProgress}
                    >
                        {isScanInProgress ? "Running task…" : "Run now"}
                    </Button>
                </div>
            </SettingsCard>
        </SettingsSection>
    );
};

export default MonitoringSettingsSection;
