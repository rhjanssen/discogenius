import { Badge, Button, Link, Text, makeStyles, tokens } from "@fluentui/react-components";
import { DoorArrowLeft20Regular } from "@fluentui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingsRow } from "@/components/settings/SettingsRow";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { useAppAuth } from "@/providers/appAuthContext";
import { api } from "@/services/api";

const UPDATE_STATUS = {
    "update-available": {
        label: "Update available",
        color: "warning",
        hint: "Pull the new Discogenius image and restart the container.",
    },
    current: { label: "Up to date", color: "success", hint: "This is the latest stable release." },
    unavailable: { label: "Not checked", color: "informative", hint: "Discogenius couldn't reach the list of releases. It tries again later." },
} as const;

const useStyles = makeStyles({
    muted: { color: tokens.colorNeutralForeground2 },
});

export function AboutSettingsSection() {
    const styles = useStyles();
    const navigate = useNavigate();
    const { isAuthActive, signOut } = useAppAuth();
    const { data: release } = useQuery({ queryKey: ["releaseInfo"], queryFn: () => api.getAppReleaseInfo() });
    const status = UPDATE_STATUS[release?.updateStatus === "update-available" || release?.updateStatus === "current" ? release.updateStatus : "unavailable"];
    return (
        <SettingsSection id="about" title="About" description="The version you run, and signing out.">
            <SettingsCard>
                <SettingsRow title="Installed version">
                    <Text>v{release?.version || __APP_VERSION__}</Text>
                </SettingsRow>
                <SettingsRow
                    title="Latest version"
                    description={(
                        <>
                            {status.hint}
                            {release?.checkedAt ? ` Checked ${new Date(release.checkedAt).toLocaleString()}.` : null}
                            {release?.latestReleaseUrl ? (
                                <>
                                    {" "}
                                    <Link inline href={release.latestReleaseUrl} target="_blank" rel="noopener noreferrer">What's new</Link>
                                </>
                            ) : null}
                        </>
                    )}
                >
                    <Badge appearance="tint" color={status.color}>{status.label}</Badge>
                    {release?.latestVersion ? <Text className={styles.muted}>v{release.latestVersion}</Text> : null}
                </SettingsRow>
            </SettingsCard>
            {isAuthActive ? (
                <SettingsCard>
                    <SettingsRow title="Sign out" description="Ends the session on this device.">
                        <Button icon={<DoorArrowLeft20Regular />} onClick={() => { signOut(); navigate("/login"); }}>Sign out</Button>
                    </SettingsRow>
                </SettingsCard>
            ) : null}
        </SettingsSection>
    );
}
