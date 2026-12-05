import {
    Radio,
    RadioGroup,
    Switch,
    Text,
    makeStyles,
    tokens,
} from "@fluentui/react-components";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsSection } from "@/components/settings/SettingsSection";
import type { QualityConfigContract } from "@contracts/config";

export type AudioQualityValue = QualityConfigContract["audio_quality"];

export interface AudioQualitySettingsSectionProps {
    audioQuality: AudioQualityValue;
    includeSpatial: boolean;
    convertAlacToFlac: boolean;
    onAudioQualityChange: (quality: AudioQualityValue) => void | Promise<void>;
    onIncludeSpatialChange: (includeSpatial: boolean) => void | Promise<void>;
    onConvertAlacToFlacChange: (convert: boolean) => void | Promise<void>;
}

const MEDIA = {
    mobile: "@media (max-width: 640px)",
};

const MODAL_LAYOUT = {
    rowPadding: {
        base: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
        mobile: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS}`,
    },
    qualityPadding: {
        base: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalM}`,
        mobile: `${tokens.spacingVerticalXXS} ${tokens.spacingHorizontalS}`,
    },
};

const rowBase = {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap" as const,
    padding: MODAL_LAYOUT.rowPadding.base,
    columnGap: tokens.spacingHorizontalM,
    rowGap: tokens.spacingVerticalXS,
    [MEDIA.mobile]: {
        padding: MODAL_LAYOUT.rowPadding.mobile,
        columnGap: tokens.spacingHorizontalS,
        rowGap: tokens.spacingVerticalXS,
    },
};

const QUALITY_OPTIONS: Array<{
    value: AudioQualityValue;
    label: string;
    description: string;
}> = [
    { value: "low", label: "Low", description: "Preferred max: lossy band — hi-res, lossless and lossy rank equally; Opus 96 kbps when converting leftover lossless" },
    { value: "normal", label: "Normal", description: "Preferred max: lossy band — hi-res ≡ lossless ≡ lossy for ranking; Opus 160 kbps when converting leftover lossless" },
    { value: "high", label: "High", description: "Preferred max: lossless — hi-res ≡ lossless; lossy only as last resort" },
    { value: "max", label: "Max", description: "Preferred max: hi-res — each step counts (hi-res > lossless > lossy)" },
];

const useStyles = makeStyles({
    section: {
        display: "flex",
        width: "100%",
        minWidth: 0,
        marginBottom: tokens.spacingVerticalNone,
        flexDirection: "column",
        gap: tokens.spacingVerticalS,
    },
    qualityOption: {
        display: "flex",
        alignItems: "flex-start",
        padding: MODAL_LAYOUT.qualityPadding.base,
        gap: tokens.spacingHorizontalM,
        cursor: "pointer",
        width: "100%",
        boxSizing: "border-box",
        "&:hover": {
            backgroundColor: tokens.colorNeutralBackground1Hover,
        },
        [MEDIA.mobile]: {
            padding: MODAL_LAYOUT.qualityPadding.mobile,
            gap: tokens.spacingHorizontalS,
        },
    },
    qualityRadioGroup: {
        display: "flex",
        flexDirection: "column",
        rowGap: tokens.spacingVerticalNone,
        gap: tokens.spacingVerticalNone,
        "& > *": {
            marginTop: tokens.spacingVerticalNone,
            marginBottom: tokens.spacingVerticalNone,
        },
    },
    qualityContent: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalNone,
        flex: 1,
    },
    mutedText: {
        color: tokens.colorNeutralForeground2,
    },
    rowAfterGroup: {
        ...rowBase,
        borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
        borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
        "&:last-child": {
            borderBottom: "none",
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
});

export const AudioQualitySettingsSection = ({
    audioQuality,
    includeSpatial,
    convertAlacToFlac,
    onAudioQualityChange,
    onIncludeSpatialChange,
    onConvertAlacToFlacChange,
}: AudioQualitySettingsSectionProps) => {
    const styles = useStyles();

    return (
        <SettingsSection
            id="audio-quality"
            title="Audio quality"
            description="Stereo library preference: acquisition planning, downloads, and upgrades. Spatial audio is a separate on/off library."
            className={styles.section}
        >
            <SettingsCard>
                <RadioGroup
                    className={styles.qualityRadioGroup}
                    value={audioQuality || "max"}
                    aria-label="Preferred stereo audio quality"
                    onChange={(_, data) => onAudioQualityChange(
                        data.value as AudioQualityValue,
                    )}
                >
                    {QUALITY_OPTIONS.map((option) => (
                        <Radio
                            key={option.value}
                            className={styles.qualityOption}
                            value={option.value}
                            label={(
                                <div className={styles.qualityContent}>
                                    <Text weight="semibold">{option.label}</Text>
                                    <Text size={200} className={styles.mutedText}>
                                        {option.description}
                                    </Text>
                                </div>
                            )}
                        />
                    ))}
                </RadioGroup>
                <div className={styles.rowAfterGroup}>
                    <div className={styles.rowContent}>
                        <Text weight="semibold">Spatial audio</Text>
                        <Text size={200} className={styles.mutedText}>
                            Enable the Spatial library for Dolby Atmos / spatial editions. Quality ladder stays on stereo; spatial is on or off.
                        </Text>
                    </div>
                    <div className={styles.rowControl}>
                        <Switch
                            aria-label="Spatial audio"
                            checked={includeSpatial}
                            onChange={(_, data) => onIncludeSpatialChange(data.checked)}
                        />
                    </div>
                </div>
                <div className={styles.rowAfterGroup}>
                    <div className={styles.rowContent}>
                        <Text weight="semibold">Convert ALAC to FLAC</Text>
                        <Text size={200} className={styles.mutedText}>
                            Repack stereo Apple Lossless (.m4a) as FLAC, bit for bit, on import and for existing files. Atmos and lossy AAC files are left alone.
                        </Text>
                    </div>
                    <div className={styles.rowControl}>
                        <Switch
                            aria-label="Convert ALAC to FLAC"
                            checked={convertAlacToFlac}
                            onChange={(_, data) => onConvertAlacToFlacChange(data.checked)}
                        />
                    </div>
                </div>
            </SettingsCard>
        </SettingsSection>
    );
};

export default AudioQualitySettingsSection;
