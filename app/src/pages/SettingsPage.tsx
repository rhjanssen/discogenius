import { Fragment, useEffect, useRef, useState, type ComponentType } from "react";
import { Link, Nav, NavItem, NavSectionHeader, Title1, makeStyles, tokens } from "@fluentui/react-components";
import { ChevronLeft20Regular, ChevronRight20Regular } from "@fluentui/react-icons";
import { Navigate, useLocation, useNavigationType, useParams } from "react-router-dom";
import { appBarHeightCssVariable, pageInsetTopDesktop, playerHeightCssVariable } from "@/components/ui/sharedLayoutStyles";
import { breakpointMedia, useBreakpoint } from "@/hooks/useBreakpoint";
import { useMediaQuery } from "@/hooks/useMediaQuery";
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

/**
 * On a wide window the categories stand in two columns, each following the one
 * above it whatever its height. Shared out so that both columns stay close to
 * the order of the list and end at about the same height.
 */
const RIGHT_COLUMN: ReadonlySet<string> = new Set(["metadata", "audio-quality", "curation", "streaming-providers", "about"]);
const twoColumnsQuery = "(min-width: 1400px)";

const readingLine = `calc(var(${appBarHeightCssVariable}, 48px) + ${pageInsetTopDesktop})`;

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
            top: readingLine,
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
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
    },
    all: {
        flex: "1 1 auto",
        minWidth: 0,
        maxWidth: "1200px",
        display: "flex",
        alignItems: "flex-start",
        gap: tokens.spacingHorizontalXXXL,
        // The section title lines up with the "Settings" title beside it.
        paddingTop: tokens.spacingVerticalXS,
    },
    column: {
        flex: "1 1 0",
        minWidth: 0,
        maxWidth: "820px",
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXXXL,
    },
    category: { scrollMarginTop: readingLine },
    back: {
        display: "inline-flex",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: tokens.spacingHorizontalXS,
        minHeight: "32px",
    },
});

/**
 * Keeps the open category at the top while the ones above it still load, until
 * somebody scrolls. From then on it answers which category is being read.
 */
function useReadCategory(opened: string | undefined, enabled: boolean) {
    const first = opened ?? CATEGORIES[0].id;
    const container = useRef<HTMLDivElement>(null);
    const [read, setRead] = useState(first);
    const { key } = useLocation();
    // Going back restores the place where somebody was, not the top of a category.
    const placeRestored = useNavigationType() === "POP" && key !== "default";

    useEffect(() => {
        const node = container.current;
        if (!enabled || !node) return;
        let held = placeRestored ? undefined : opened;
        const hold = () => {
            if (held) document.getElementById(`settings-${held}`)?.scrollIntoView({ block: "start" });
        };
        const release = () => { held = undefined; };
        const follow = () => {
            if (held) return;
            const { scrollHeight, clientHeight, scrollTop } = document.documentElement;
            let current = CATEGORIES[0].id;
            let currentTop = -Infinity;
            for (const { id } of CATEGORIES) {
                const category = document.getElementById(`settings-${id}`);
                if (!category) continue;
                const { top } = category.getBoundingClientRect();
                const line = Number.parseFloat(getComputedStyle(category).scrollMarginTop);
                // Of two side by side, the first.
                if (top <= line + 1 && top > currentTop) [current, currentTop] = [id, top];
            }
            const atEnd = scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 2;
            setRead(atEnd ? CATEGORIES[CATEGORIES.length - 1].id : current);
        };
        setRead(first);
        hold();
        const sizes = new ResizeObserver(hold);
        sizes.observe(node);
        const gestures = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
        gestures.forEach((gesture) => window.addEventListener(gesture, release, { passive: true }));
        window.addEventListener("scroll", follow, { passive: true });
        return () => {
            sizes.disconnect();
            gestures.forEach((gesture) => window.removeEventListener(gesture, release));
            window.removeEventListener("scroll", follow);
        };
    }, [enabled, first, key, opened, placeRestored]);

    return { container, read };
}

/**
 * One page with every setting, beside a list of categories that follows along.
 * Without room for both, `/settings` is the list and each category a page of its own.
 */
const SettingsPage = () => {
    const styles = useStyles();
    const { section } = useParams<{ section: string }>();
    const navigateTo = useNavigateTo();
    const sideBySide = useBreakpoint() === "expanded";
    const twoColumns = useMediaQuery(twoColumnsQuery);
    const open = CATEGORIES.find((category) => category.id === section);
    const { container, read } = useReadCategory(open?.id, sideBySide);

    if (section && !open) return <Navigate to="/settings" replace />;

    return (
        <div className={styles.layout} data-testid="settings-layout">
            {sideBySide || !open ? (
                <nav className={styles.nav} aria-label="Settings sections">
                    <Title1 as="h1">Settings</Title1>
                    <Nav selectedValue={sideBySide ? read : ""} className={styles.list}>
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
            {sideBySide ? (
                <div ref={container} className={styles.all}>
                    {(twoColumns ? [false, true] : [undefined]).map((right) => (
                        <div key={String(right)} className={styles.column}>
                            {CATEGORIES.filter(({ id }) => right === undefined || RIGHT_COLUMN.has(id) === right).map(({ id, Panel }) => (
                                <div key={id} id={`settings-${id}`} className={styles.category}>
                                    <Panel />
                                </div>
                            ))}
                        </div>
                    ))}
                </div>
            ) : open ? (
                <div className={styles.panel}>
                    <h1 className="visually-hidden">{open.label} settings</h1>
                    <Link href="/settings" onClick={navigateTo("/settings")} appearance="subtle" className={styles.back}>
                        <ChevronLeft20Regular />
                        Settings
                    </Link>
                    <open.Panel key={open.id} />
                </div>
            ) : null}
        </div>
    );
};

export default SettingsPage;
