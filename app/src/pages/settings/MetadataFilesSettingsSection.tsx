import { Button, Select, makeStyles } from "@fluentui/react-components";
import type { MetadataConfigContract } from "@contracts/config";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsGroup, SettingsRow, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useQueuedAction } from "@/hooks/useQueuedAction";
import { useUserSettings } from "@/hooks/useUserSettings";
import { api } from "@/services/api";

const useStyles = makeStyles({ select: { width: "240px", maxWidth: "100%" } });

export function MetadataFilesSettingsSection() {
    const styles = useStyles();
    const { query, metadataSettings: metadata, qualitySettings, updateMetadataSettings, updateQualitySettings } = useUserSettings();
    const cleanUp = useQueuedAction({
        queued: { title: "Clean-up queued", description: "Follow it under Tasks." },
        failed: "Couldn't start the clean-up",
    });
    const toggle = (key: keyof MetadataConfigContract & (
        "scrub_audio_tags" | "save_album_cover" | "save_nfo" | "save_lyrics" | "save_artist_picture" | "save_video_thumbnail" | "embed_video_thumbnail"
    )) => ({ checked: metadata?.[key] === true, onChange: (checked: boolean) => void updateMetadataSettings({ [key]: checked }) });
    // `sync` is an older name for writing all files.
    const tagPolicy = metadata?.write_audio_tags_policy === "sync" ? "all_files" : metadata?.write_audio_tags_policy ?? "no";
    const albumArtist = metadata?.album_artist_mode ?? (metadata?.full_album_artist_credit === true ? "picard" : "plex_jellyfin");

    return (
        <SettingsSection id="metadata" title="Metadata" description="What Discogenius writes in your files, and what it keeps beside them.">
            <SettingsLoaded queries={[query]}>
                {() => (
                    <>
                        <SettingsGroup title="Tags">
                            <SettingsCard>
                                <SettingsRow title="Write tags" description="Titles, artists, dates and MusicBrainz numbers, in music and videos. Your own extra tags stay.">
                                    <Select
                                        className={styles.select}
                                        aria-label="Write tags"
                                        value={tagPolicy}
                                        onChange={(_, data) => void updateMetadataSettings({ write_audio_tags_policy: data.value as "no" | "new_files" | "all_files" })}
                                    >
                                        <option value="no">Never</option>
                                        <option value="new_files">New downloads only</option>
                                        <option value="all_files">All imported files</option>
                                    </Select>
                                </SettingsRow>
                                <SettingsRow
                                    title="Album artist"
                                    description="Plex and Jellyfin show an album under one artist. Navidrome reads the full credit, such as “A & B”. Files always hold both."
                                >
                                    <Select
                                        className={styles.select}
                                        aria-label="Album artist"
                                        value={albumArtist}
                                        onChange={(_, data) => void updateMetadataSettings({ album_artist_mode: data.value as "plex_jellyfin" | "picard" })}
                                    >
                                        <option value="plex_jellyfin">One artist (Plex, Jellyfin)</option>
                                        <option value="picard">Full credit (Picard)</option>
                                    </Select>
                                </SettingsRow>
                                <SettingsToggle
                                    title="Remove other tags"
                                    description="Also deletes tags that Discogenius does not write itself."
                                    {...toggle("scrub_audio_tags")}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Artwork">
                            <SettingsCard>
                                <SettingsRow title="Preferred artwork" description="The other source fills in when this one has nothing.">
                                    <Select
                                        className={styles.select}
                                        aria-label="Preferred artwork"
                                        value={metadata?.artwork_preference === "provider" ? "provider" : "canonical"}
                                        onChange={(_, data) => void updateMetadataSettings({ artwork_preference: data.value as "canonical" | "provider" })}
                                    >
                                        <option value="canonical">Catalog</option>
                                        <option value="provider">Streaming service</option>
                                    </Select>
                                </SettingsRow>
                                <SettingsToggle
                                    title="Covers in music files"
                                    description="Written together with the tags."
                                    checked={qualitySettings?.embed_cover !== false}
                                    onChange={(embed_cover) => void updateQualitySettings({ embed_cover })}
                                />
                                <SettingsToggle title="Covers in album folders" description="Animated covers too, when a service has them." {...toggle("save_album_cover")} />
                                <SettingsToggle title="Pictures in artist folders" description="The portrait, and a wide background for Kodi and Jellyfin." {...toggle("save_artist_picture")} />
                                <SettingsToggle title="Thumbnails in video files" {...toggle("embed_video_thumbnail")} />
                                <SettingsToggle title="Thumbnails next to videos" {...toggle("save_video_thumbnail")} />
                                <SettingsRow title="Artwork cache" description="Deletes downloaded originals that your library already holds. The small previews stay.">
                                    <Button disabledFocusable={cleanUp.running} onClick={() => void cleanUp.run(() => api.cleanupArtworkCache())}>
                                        Clean up
                                    </Button>
                                </SettingsRow>
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Extra files">
                            <SettingsCard>
                                <SettingsToggle title="Lyrics" description="A lyrics file next to each song, synced when available. From the streaming service, or else from LRCLIB." {...toggle("save_lyrics")} />
                                <SettingsToggle title="NFO files" description="Details of artists, albums and videos for Kodi and Jellyfin." {...toggle("save_nfo")} />
                            </SettingsCard>
                        </SettingsGroup>
                    </>
                )}
            </SettingsLoaded>
        </SettingsSection>
    );
}
