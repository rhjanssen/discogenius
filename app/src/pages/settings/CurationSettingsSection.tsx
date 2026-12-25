import { Button, Spinner } from "@fluentui/react-components";
import { ArrowSortDownLines20Regular } from "@fluentui/react-icons";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsLoaded } from "@/components/settings/SettingsLoaded";
import { SettingsChecks, SettingsGroup, SettingsRow, SettingsToggle } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useCurationConfig } from "@/hooks/useCurationConfig";
import { useQueuedAction } from "@/hooks/useQueuedAction";
import { api } from "@/services/api";
import { CreditedAlbumsSetting } from "./CreditedAlbumsSetting";

const RELEASE_TYPES = [
    { key: "include_album", title: "Albums" },
    { key: "include_ep", title: "EPs" },
    { key: "include_single", title: "Singles" },
    { key: "include_broadcast", title: "Broadcasts" },
    { key: "include_other", title: "Other" },
] as const;

const SPECIAL_TYPES = [
    { key: "include_compilation", title: "Compilations" },
    { key: "include_soundtrack", title: "Soundtracks" },
    { key: "include_live", title: "Live" },
    { key: "include_remix", title: "Remixes" },
    { key: "include_dj_mix", title: "DJ mixes" },
    { key: "include_mixtape_street", title: "Mixtapes" },
    { key: "include_demo", title: "Demos" },
    { key: "include_audiobook", title: "Audiobooks" },
    { key: "include_field_recording", title: "Field recordings" },
    { key: "include_spokenword", title: "Spoken word" },
    { key: "include_interview", title: "Interviews" },
    { key: "include_audio_drama", title: "Audio dramas" },
] as const;

/** MusicBrainz release statuses. These decide which editions curation may pick, not which albums are listed. */
const STATUSES = [
    { key: "include_status_official", title: "Official" },
    { key: "include_status_promotion", title: "Promotion" },
    { key: "include_status_bootleg", title: "Bootleg" },
    { key: "include_status_pseudo_release", title: "Pseudo-release" },
    { key: "include_status_withdrawn", title: "Withdrawn" },
    { key: "include_status_cancelled", title: "Cancelled" },
    { key: "include_status_expunged", title: "Expunged" },
] as const;

export function CurationSettingsSection() {
    const curation = useCurationConfig();
    const config = curation.data;
    const curate = useQueuedAction({
        queued: { title: "Curation queued", description: "Every followed artist is curated in the background." },
        failed: "Couldn't queue curation",
    });
    return (
        <SettingsSection
            id="curation"
            title="Filters"
            description="Which music of the artists you follow to keep, and in which version. What you choose yourself on an album is never changed."
        >
            <SettingsLoaded queries={[curation]}>
                {() => (
                    <>
                        <SettingsGroup title="Double versions">
                            <SettingsCard>
                                <SettingsToggle
                                    title="Remove duplicates"
                                    description="Keeps only the editions that are needed to have every song once. Off keeps one edition of every album."
                                    checked={config?.enable_redundancy_filter !== false}
                                    onChange={(enable_redundancy_filter) => void curation.update({ enable_redundancy_filter })}
                                />
                                <SettingsToggle
                                    title="As few albums as possible"
                                    description="A compilation may replace the albums it repeats. Off keeps the original albums, and takes a compilation only for songs that are nowhere else."
                                    checked={config?.compilation_policy === "fewest_albums"}
                                    onChange={(checked) => void curation.update({ compilation_policy: checked ? "fewest_albums" : "original_discography" })}
                                />
                                <SettingsToggle
                                    title="Skip shorter single versions"
                                    description="A radio edit counts as the song on the album, so it is no reason to keep the single. Files you already have stay."
                                    checked={config?.skip_single_versions === true}
                                    onChange={(skip_single_versions) => void curation.update({ skip_single_versions })}
                                />
                                <SettingsToggle
                                    title="Prefer explicit"
                                    description="When there is a clean and an explicit version, keep the explicit one."
                                    checked={config?.prefer_explicit !== false}
                                    onChange={(prefer_explicit) => void curation.update({ prefer_explicit })}
                                />
                                <SettingsToggle
                                    title="Only what can be downloaded"
                                    description="Skips releases that none of your services has."
                                    checked={config?.require_provider_availability === true}
                                    onChange={(require_provider_availability) => void curation.update({ require_provider_availability })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <CreditedAlbumsSetting
                            value={config?.credited_scope ?? "release_and_track_credit"}
                            onChange={(credited_scope) => void curation.update({ credited_scope })}
                        />
                        <SettingsGroup title="Release types">
                            <SettingsCard>
                                <SettingsChecks
                                    label="Release types"
                                    options={RELEASE_TYPES}
                                    isChecked={(key) => config?.[key] !== false}
                                    onChange={(key, checked) => void curation.update({ [key]: checked })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Special releases" description="A release with several of these labels is kept when one of them is on. Live, remixes and demos count for single songs too: with Live off, no compilation is kept for one live song.">
                            <SettingsCard>
                                <SettingsChecks
                                    label="Special releases"
                                    options={SPECIAL_TYPES}
                                    isChecked={(key) => config?.[key] === true}
                                    onChange={(key, checked) => void curation.update({ [key]: checked })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsGroup title="Release status" description="Other editions stay listed on the album's page, where you can still choose them.">
                            <SettingsCard>
                                <SettingsChecks
                                    label="Release status"
                                    options={STATUSES}
                                    isChecked={(key) => config?.[key] === true}
                                    onChange={(key, checked) => void curation.update({ [key]: checked })}
                                />
                            </SettingsCard>
                        </SettingsGroup>
                        <SettingsCard>
                            <SettingsRow title="Curate library" description="Applies these filters now, instead of at the next check.">
                                <Button
                                    icon={curate.running ? <Spinner size="tiny" /> : <ArrowSortDownLines20Regular />}
                                    disabledFocusable={curate.running}
                                    onClick={() => void curate.run(() => api.queueCuration())}
                                >
                                    Curate now
                                </Button>
                            </SettingsRow>
                        </SettingsCard>
                    </>
                )}
            </SettingsLoaded>
        </SettingsSection>
    );
}
