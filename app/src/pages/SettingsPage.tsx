import { Fragment, type ComponentType } from "react";
import { Link, Nav, NavItem, NavSectionHeader, Title1, makeStyles, tokens } from "@fluentui/react-components";
import { ChevronLeft20Regular, ChevronRight20Regular } from "@fluentui/react-icons";
import { Navigate, useParams } from "react-router-dom";
import { appBarHeightCssVariable, pageInsetTopDesktop, playerHeightCssVariable } from "@/components/ui/sharedLayoutStyles";
import { breakpointMedia, useBreakpoint } from "@/hooks/useBreakpoint";
import { useNavigateTo } from "@/hooks/useNavigateTo";
import { materialTokens } from "@/theme/theme";
import { AboutSettingsSection } from "@/pages/settings/AboutSettingsSection";
import { AppearanceSettingsSection } from "@/pages/settings/AppearanceSettingsSection";
import { AudioQualitySettingsSection } from "@/pages/settings/AudioQualitySettingsSection";
import { CurationSettingsSection } from "@/pages/settings/CurationSettingsSection";
import { MediaServersSettingsSection } from "@/pages/settings/MediaServersSettingsSection";
import { MetadataFilesSettingsSection } from "@/pages/settings/MetadataFilesSettingsSection";
import { MetadataSourceSettingsSection } from "@/pages/settings/MetadataSourceSettingsSection";
import { MonitoringSettingsSection } from "@/pages/settings/MonitoringSettingsSection";
import { MusicVideosSettingsSection } from "@/pages/settings/MusicVideosSettingsSection";
import { MediaManagementSettingsSection } from "@/pages/settings/NamingSettingsSection";
import { NotificationsSettingsSection } from "@/pages/settings/NotificationsSettingsSection";
import { ProvidersSettingsSection } from "@/pages/settings/ProvidersSettingsSection";

interface SettingsCategory {
    id: string;
    label: string;
    Panel: ComponentType;
}

const GROUPS: Array<{ label: string; categories: SettingsCategory[] }> = [
    {
        label: "Library",
        categories: [
            { id: "media-management", label: "Media management", Panel: MediaManagementSettingsSection },
            { id: "metadata", label: "Metadata", Panel: MetadataFilesSettingsSection },
            { id: "metadata-source", label: "Metadata source", Panel: MetadataSourceSettingsSection },
        ],
    },
    {
        label: "What to keep",
        categories: [
            { id: "audio-quality", label: "Audio", Panel: AudioQualitySettingsSection },
            { id: "music-videos", label: "Music videos", Panel: MusicVideosSettingsSection },
            { id: "curation", label: "Filters", Panel: CurationSettingsSection },
            { id: "monitoring", label: "Monitoring", Panel: MonitoringSettingsSection },
        ],
    },
    {
        label: "Connections",
        categories: [
            { id: "streaming-providers", label: "Streaming services", Panel: ProvidersSettingsSection },
            { id: "media-servers", label: "Media servers", Panel: MediaServersSettingsSection },
            { id: "notifications", label: "Notifications", Panel: NotificationsSettingsSection },
        ],
    },
    {
        label: "Discogenius",
        categories: [
            { id: "appearance", label: "Appearance", Panel: AppearanceSettingsSection },
            { id: "about", label: "About", Panel: AboutSettingsSection },
        ],
    },
];

const CATEGORIES = GROUPS.flatMap((group) => group.categories);

const useStyles = makeStyles({
    layout: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
        minWidth: 0,
        [breakpointMedia.expanded]: {
            flexDirection: "row",
            alignItems: "flex-start",
            gap: tokens.spacingHorizontalXXL,
        },
    },
    nav: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalS,
        flexShrink: 0,
        [breakpointMedia.expanded]: {
            width: "220px",
            position: "sticky",
            top: `calc(var(${appBarHeightCssVariable}, 48px) + ${pageInsetTopDesktop})`,
            maxHeight: `calc(100dvh - var(${appBarHeightCssVariable}, 48px) - var(${playerHeightCssVariable}, 0px) - ${pageInsetTopDesktop} - ${tokens.spacingVerticalM})`,
            overflowY: "auto",
        },
    },
    list: {
        // Fluent draws the selection pill 16 px left of an item; keep it inside the column.
        paddingInlineStart: tokens.spacingHorizontalM,
        [breakpointMedia.compactOnly]: { paddingInlineStart: 0 },
    },
    item: {
        backgroundColor: tokens.colorTransparentBackground,
        ":hover": { backgroundColor: materialTokens.fillSubtleHover },
        ":active": { backgroundColor: materialTokens.fillSubtlePressed },
    },
    itemContent: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        width: "100%",
        // A list to tap on a phone; beside the settings Fluent's own height fits them all.
        [breakpointMedia.compactOnly]: { minHeight: "32px" },
    },
    panel: {
        flex: "1 1 auto",
        minWidth: 0,
        maxWidth: "820px",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
        // The section title lines up with the "Settings" title beside it.
        [breakpointMedia.expanded]: { paddingTop: tokens.spacingVerticalXS },
    },
    back: {
        display: "inline-flex",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: tokens.spacingHorizontalXS,
        minHeight: "32px",
    },
});

/**
 * Windows Settings: a list of categories with the open one beside it. Without
 * room for both, `/settings` is the list and each category a page of its own.
 */
const SettingsPage = () => {
    const styles = useStyles();
    const { section } = useParams<{ section: string }>();
    const navigateTo = useNavigateTo();
    const sideBySide = useBreakpoint() === "expanded";
    const open = CATEGORIES.find((category) => category.id === section);

    if (section && !open) return <Navigate to="/settings" replace />;

    const shown = open ?? (sideBySide ? CATEGORIES[0] : undefined);

    return (
        <div className={styles.layout} data-testid="settings-layout">
            {sideBySide || !shown ? (
                <nav className={styles.nav} aria-label="Settings sections">
                    <Title1 as="h1">Settings</Title1>
                    <Nav selectedValue={shown?.id} className={styles.list}>
                        {GROUPS.map((group) => (
                            <Fragment key={group.label}>
                                <NavSectionHeader role="heading" aria-level={2}>{group.label}</NavSectionHeader>
                                {group.categories.map(({ id, label }) => (
                                    <NavItem key={id} value={id} href={`/settings/${id}`} onClick={navigateTo(`/settings/${id}`)} className={styles.item}>
                                        <span className={styles.itemContent}>
                                            {label}
                                            {sideBySide ? null : <ChevronRight20Regular />}
                                        </span>
                                    </NavItem>
                                ))}
                            </Fragment>
                        ))}
                    </Nav>
                </nav>
            ) : null}
            {shown ? (
                <div className={styles.panel}>
                    {sideBySide ? null : (
                        <>
                            <h1 className="visually-hidden">{shown.label} settings</h1>
                            <Link href="/settings" onClick={navigateTo("/settings")} appearance="subtle" className={styles.back}>
                                <ChevronLeft20Regular />
                                Settings
                            </Link>
                        </>
                    )}
                    <shown.Panel key={shown.id} />
                </div>
            ) : null}
        </div>
    );
};

export default SettingsPage;
