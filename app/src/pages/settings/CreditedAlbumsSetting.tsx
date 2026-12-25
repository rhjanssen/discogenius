import { useState } from "react";
import {
    Button,
    Dialog,
    DialogActions,
    DialogBody,
    DialogContent,
    DialogSurface,
    DialogTitle,
    Spinner,
    Text,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { CREDITED_SCOPE_VALUES, type CreditedAlbumsContract, type CreditedScope } from "@contracts/config";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsChoices, SettingsGroup } from "@/components/settings/SettingsRow";
import { api } from "@/services/api";
import { formatFileSize } from "@/utils/format";

const count = (value: number, noun: string) => `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;

function leaving(albums: CreditedAlbumsContract, scope: CreditedScope) {
    const parts = [...(scope === "primary_only" ? [albums.shared] : []), ...(scope !== "release_and_track_credit" ? [albums.appearsOn] : [])];
    return parts.reduce((sum, part) => ({
        albums: sum.albums + part.albums, files: sum.files + part.files, bytes: sum.bytes + part.bytes,
    }), { albums: 0, files: 0, bytes: 0 });
}

/** Which albums by others come along with an artist you follow. Fewer asks first, and says how many leave. */
export function CreditedAlbumsSetting({ value, onChange }: {
    value: CreditedScope;
    onChange: (value: CreditedScope) => void;
}) {
    const [asked, setAsked] = useState<CreditedScope>(value);
    const [open, setOpen] = useState(false);
    const { data: albums, isFetching, isError, refetch } = useQuery({ queryKey: ["creditedAlbums"], queryFn: () => api.getCreditedAlbums() });
    const monitoring = useQuery({ queryKey: ["monitoringConfig"], queryFn: async () => (await api.getMonitoringStatus()).config });
    const now = (part: { albums: number } | undefined) => (part?.albums ? ` You have ${count(part.albums, "album")} because of this.` : "");
    const effect = albums && !isFetching ? leaving(albums, asked) : null;

    const choose = (next: CreditedScope) => {
        if (CREDITED_SCOPE_VALUES.indexOf(next) > CREDITED_SCOPE_VALUES.indexOf(value)) return onChange(next);
        setAsked(next);
        setOpen(true);
        // Curation may have added albums since this page opened.
        void refetch();
    };

    return (
        <SettingsGroup title="Albums with other artists" description="What comes along with an artist you follow. An album is always kept in the folder of its first artist.">
            <SettingsCard>
                <SettingsChoices
                    label="Albums with other artists"
                    value={value}
                    onChange={choose}
                    options={[
                        { value: "primary_only", label: "Only their own albums", description: "Albums where they are the first artist." },
                        {
                            value: "release_credit",
                            label: "Also albums they share",
                            description: `Albums they made together with another artist, who is named first.${now(albums?.shared)}`,
                        },
                        {
                            value: "release_and_track_credit",
                            label: "Also albums by others they appear on",
                            description: `One song with them brings in the whole album, such as a guest appearance or a remix. A compilation only comes for a song that is nowhere else.${now(albums?.appearsOn)}`,
                        },
                    ]}
                />
            </SettingsCard>
            <Dialog open={open} onOpenChange={(_, state) => setOpen(state.open)}>
                <DialogSurface>
                    <DialogBody>
                        <DialogTitle>Keep fewer albums by others?</DialogTitle>
                        <DialogContent>
                            {isError && !isFetching ? <Text>Couldn't count the albums. Try again in a moment.</Text> : !effect || !monitoring.data ? <Spinner label="Counting albums…" /> : (
                                <Text>
                                    {effect.albums === 0 ? "No album leaves now." : (
                                        `${count(effect.albums, "album")} with ${count(effect.files, "file")} (${formatFileSize(effect.bytes)}) will no longer be monitored. ${monitoring.data.removeUnmonitoredFiles
                                            ? "Their files are removed, because Remove unmonitored files is on."
                                            : "The files stay, because Remove unmonitored files is off."} Albums you chose yourself stay.`
                                    )}
                                </Text>
                            )}
                        </DialogContent>
                        <DialogActions>
                            <Button onClick={() => setOpen(false)}>Cancel</Button>
                            <Button
                                appearance="primary"
                                disabledFocusable={!effect || !monitoring.data}
                                onClick={() => {
                                    onChange(asked);
                                    setOpen(false);
                                }}
                            >
                                Keep fewer
                            </Button>
                        </DialogActions>
                    </DialogBody>
                </DialogSurface>
            </Dialog>
        </SettingsGroup>
    );
}
