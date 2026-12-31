import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsChecks, SettingsChoices, SettingsSegments, SettingsGroup, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useCurationConfig } from "@/hooks/useCurationConfig";
import { useUserSettings } from "@/hooks/useUserSettings";

const QUALITIES = [
    { value: "sd", label: "480p" },
    { value: "hd", label: "720p" },
    { value: "fhd", label: "1080p" },
    { value: "uhd", label: "2160p" },
] as const;

const CODECS = [
    { value: "h264", label: "H.264" },
    { value: "vp9", label: "VP9" },
    { value: "av1", label: "AV1" },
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
                        <SettingsCard>
                            <SettingsSegments
                                title="Video quality"
                                description="Downloads this resolution, or the best one below it."
                                value={qualitySettings?.video_quality ?? "uhd"}
                                options={QUALITIES}
                                onChange={(video_quality) => void updateQualitySettings({ video_quality })}
                            />
                            <SettingsSegments
                                title="Preferred codec"
                                description="Used when a video comes in several codecs at the same resolution, which only YouTube Music offers. H.264 plays on every device. VP9 files are smaller and play on most. AV1 files are the smallest and need a recent device."
                                value={qualitySettings?.video_codec ?? "h264"}
                                options={CODECS}
                                onChange={(video_codec) => void updateQualitySettings({ video_codec })}
                            />
                        </SettingsCard>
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
