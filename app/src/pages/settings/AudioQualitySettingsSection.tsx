import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, SpinButton, makeStyles } from "@fluentui/react-components";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsRow, SettingsSegments, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useCurationConfig } from "@/hooks/useCurationConfig";
import { useUserSettings } from "@/hooks/useUserSettings";
import { QUALITIES } from "./settingsOptions";

const useStyles = makeStyles({
    workers: { width: "96px" },
    advanced: { marginLeft: 0, marginRight: 0 },
});

export function AudioQualitySettingsSection() {
    const styles = useStyles();
    const { query, qualitySettings, updateQualitySettings } = useUserSettings();
    const curation = useCurationConfig();
    const quality = qualitySettings?.audio_quality ?? "max";
    return (
        <SettingsSection id="audio-quality" title="Audio" description="The quality to download and keep.">
            <SettingsLoaded queries={[query, curation]}>
                {() => (
                    <>
                        <SettingsCard>
                            <SettingsSegments
                                title="Audio quality"
                                description={QUALITIES.find(({ value }) => value === quality)?.description}
                                value={quality}
                                options={QUALITIES}
                                onChange={(audio_quality) => void updateQualitySettings({ audio_quality })}
                            />
                            <SettingsToggle
                                title="Spatial audio"
                                description="Also keep a separate Dolby Atmos library, next to the stereo one."
                                checked={curation.data?.include_spatial === true}
                                onChange={(include_spatial) => void curation.update({ include_spatial })}
                            />
                        </SettingsCard>
                        <SettingsCard>
                            <Accordion collapsible>
                                <AccordionItem value="advanced">
                                    <AccordionHeader>Advanced</AccordionHeader>
                                    <AccordionPanel className={styles.advanced}>
                                        <SettingsToggle
                                            title="Store lossless audio as FLAC"
                                            description="Converts ALAC, WAV, AIFF, WavPack and APE without any loss, and checks the result bit for bit. Tags, lyrics and artwork are kept. Lossy, Dolby Atmos and multichannel files are never touched."
                                            checked={qualitySettings?.lossless_storage !== "off"}
                                            onChange={(checked) => void updateQualitySettings({ lossless_storage: checked ? "flac" : "off" })}
                                        />
                                        <SettingsToggle
                                            title="Recompress FLAC files"
                                            description="Compresses FLAC files harder (level 8) when that saves more than 0.5% or 1 MiB. The task Check FLAC Compression shows beforehand what it would save."
                                            checked={qualitySettings?.recompress_flac_level8 === true}
                                            onChange={(recompress_flac_level8) => void updateQualitySettings({ recompress_flac_level8 })}
                                        />
                                        <SettingsRow
                                            title="Files at the same time"
                                            description="How many files are converted or measured at once. 0 is automatic: half the processor threads, and at most 4 on a hard disk."
                                        >
                                            <SpinButton
                                                className={styles.workers}
                                                aria-label="Files at the same time"
                                                min={0}
                                                max={64}
                                                value={qualitySettings?.file_pass_workers ?? 0}
                                                onChange={(_, data) => {
                                                    const next = data.value ?? Number(data.displayValue);
                                                    if (Number.isInteger(next) && next >= 0) void updateQualitySettings({ file_pass_workers: next });
                                                }}
                                            />
                                        </SettingsRow>
                                    </AccordionPanel>
                                </AccordionItem>
                            </Accordion>
                        </SettingsCard>
                    </>
                )}
            </SettingsLoaded>
        </SettingsSection>
    );
}
