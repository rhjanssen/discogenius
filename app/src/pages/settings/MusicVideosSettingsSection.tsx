import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsChecks, SettingsChoices, SettingsGroup, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useCurationConfig } from "@/hooks/useCurationConfig";
import { useUserSettings } from "@/hooks/useUserSettings";

const QUALITIES = [
    { value: "uhd", label: "Ultra HD (2160p)" },
    { value: "fhd", label: "Full HD (1080p)" },
    { value: "hd", label: "HD (720p)" },
    { value: "sd", label: "SD (480p)" },
] as const;

const TYPES = [
    { key: "include_video_official", title: "Official video" },
    { key: "include_video_live", title: "Live" },
    { key: "include_video_lyric", title: "Lyric" },
    // Also covers "Official Audio" cuts.
    { key: "include_video_visualizer", title: "Visualiser" },
] as const;

const FOLDERS = [
    { value: "separated", label: "Video library", description: "Every video goes to the video library folder." },
    { value: "inline", label: "Next to its song", description: "A video of a song you keep goes in that album's folder. Other videos go to the video library." },
    { value: "inline_only", label: "Only next to its song", description: "As above, and videos without a kept song are not downloaded." },
] as const;

export function MusicVideosSettingsSection() {
    const { query, qualitySettings, pathSettings, updateQualitySettings, updatePathSettings } = useUserSettings();
    const curation = useCurationConfig();
    return (
        <SettingsSection id="music-videos" title="Music videos" description="Which music videos to keep, and where.">
            <SettingsLoaded queries={[query, curation]}>
                {() => (
                    <>
                        <SettingsCard>
                            <SettingsToggle
                                title="Monitor music videos"
                                description="Download the videos of the artists you follow."
                                checked={curation.data?.include_videos === true}
                                onChange={(include_videos) => void curation.update({ include_videos })}
                            />
                        </SettingsCard>
                        <SettingsGroup title="Types" description="Videos of other types are not downloaded.">
                            <SettingsCard>
                                <SettingsChecks
                                    label="Types"
                                    options={TYPES}
                                    isChecked={(key) => curation.data?.[key] !== false}
                                    onChange={(key, checked) => void curation.update({ [key]: checked })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Highest quality">
                            <SettingsCard>
                                <SettingsChoices
                                    label="Highest quality"
                                    value={qualitySettings?.video_quality ?? "uhd"}
                                    options={QUALITIES}
                                    onChange={(video_quality) => void updateQualitySettings({ video_quality })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Folder">
                            <SettingsCard>
                                <SettingsChoices
                                    label="Folder"
                                    value={pathSettings?.video_folder_layout ?? "separated"}
                                    options={FOLDERS}
                                    onChange={(video_folder_layout) => void updatePathSettings({ video_folder_layout })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                    </>
                )}
            </SettingsLoaded>
        </SettingsSection>
    );
}
