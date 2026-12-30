import React, { Fragment, useCallback, useMemo, useState, useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
    useId,
    Label,
    SearchBox,
    Button,
    Spinner,
    Avatar,
    Text,
    makeStyles,
    tokens,
    Card,
    TabList,
    Tab,
    Body1,
    Caption1,
    Subtitle2,
    Tooltip,
    mergeClasses,
    MessageBar,
    MessageBarActions,
    MessageBarBody,
} from "@fluentui/react-components";
import {
  Add24Regular,
  MusicNote220Regular,
  Video20Regular,
  EyeOff24Regular,
  ArrowDownload24Regular,
  Add24Filled,
  EyeOff24Filled,
  ArrowDownload24Filled,
  bundleIcon
} from "@fluentui/react-icons";
import { useSearch, SearchResultItem, type SearchLeg } from "@/hooks/useSearch";
import { ErrorState } from "@/components/ui/ContentState";
import { MediaCard } from "@/components/cards/MediaCard";
import { mediaCoverProxySrc, mediaCoverSrc } from "@/utils/artwork";
import { api } from "@/services/api";
import { useAlbumDownload } from "@/hooks/useAlbumDownload";
import { useToast } from "@/hooks/useToast";
import { navigateToAlbum, navigateToAlbumTrack } from "@/utils/albumNavigation";
import { navigateToVideo } from "@/utils/videoNavigation";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import { OPEN_SEARCH_EVENT } from "@/utils/appEvents";
import { AUTOMATIC_ARTIST_LIBRARY_SCOPE } from "@/utils/artistMonitoring";
import { acrylicTransientAttribute } from "@/theme/materials";
import { materialTokens, searchUnderlineGradient } from "@/theme/theme";
import { useTheme } from "@/providers/themeContext";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { visuallyHiddenStyle } from "@/components/ui/sharedLayoutStyles";

const Add24 = bundleIcon(Add24Filled, Add24Regular);
const EyeOff24 = bundleIcon(EyeOff24Filled, EyeOff24Regular);
const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);

const searchBoxRadius = tokens.borderRadiusCircular;
const searchUnderlineHeight = "4px";
const searchUnderlineOverlayHeight = "16px";
const searchUnderlineExpandAfter = {
    transform: "scaleX(1)",
    opacity: 1,
    transitionProperty: "transform, opacity",
    transitionDuration: tokens.durationNormal,
    transitionTimingFunction: tokens.curveDecelerateMid,
    transitionDelay: "0ms",
};

const useStyles = makeStyles({
    container: {
        position: "relative",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        overflow: "visible",
    },
    searchBox: {
        width: "100%",
        borderRadius: searchBoxRadius,
        overflow: "hidden",
        isolation: "isolate",
        borderTopColor: "transparent !important",
        borderRightColor: "transparent !important",
        borderBottomColor: "transparent !important",
        borderLeftColor: "transparent !important",
        boxShadow: "none",
        "&:hover": {
            borderTopColor: "transparent !important",
            borderRightColor: "transparent !important",
            borderBottomColor: "transparent !important",
            borderLeftColor: "transparent !important",
            boxShadow: "none",
        },
        "&:active": {
            borderTopColor: "transparent !important",
            borderRightColor: "transparent !important",
            borderBottomColor: "transparent !important",
            borderLeftColor: "transparent !important",
            boxShadow: "none",
        },
        "&&:focus-within": {
            borderBottomColor: "transparent !important",
            borderTopColor: "transparent !important",
            borderRightColor: "transparent !important",
            borderLeftColor: "transparent !important",
            borderBottomStyle: "solid",
            boxShadow: "none",
        },
        "&&:focus-within:active": {
            borderBottomColor: "transparent !important",
            borderTopColor: "transparent !important",
            borderRightColor: "transparent !important",
            borderLeftColor: "transparent !important",
            borderBottomStyle: "solid",
            boxShadow: "none",
        },
        "&::after": {
            left: "-2px",
            right: "-2px",
            bottom: "-2px",
            height: searchUnderlineOverlayHeight,
            backgroundImage: "var(--dg-search-underline-gradient)",
            backgroundPosition: "left bottom",
            backgroundRepeat: "no-repeat",
            backgroundSize: "calc(100% + 4px) 4px",
            clipPath: `inset(calc(100% - ${searchUnderlineHeight}) 0 0 0 round 0 0 ${searchBoxRadius} ${searchBoxRadius})`,
            borderBottom: "none",
            borderBottomLeftRadius: searchBoxRadius,
            borderBottomRightRadius: searchBoxRadius,
            transformOrigin: "center",
            transform: "scaleX(0)",
            opacity: 0,
            transitionProperty: "transform, opacity",
            transitionDuration: tokens.durationNormal,
            transitionTimingFunction: tokens.curveEasyEase,
            transitionDelay: "0ms",
            zIndex: 2,
            pointerEvents: "none",
        },
        "&:focus-within::after": searchUnderlineExpandAfter,
        "&:focus-within:active::after": searchUnderlineExpandAfter,
    },
    searchBoxOpen: {
        "&::after": searchUnderlineExpandAfter,
    },
    resultsContainer: {
        position: "fixed",
        // Acrylic comes from the transient-surface rule in theme/materials.ts.
        border: `${tokens.strokeWidthThin} solid ${materialTokens.strokeFlyout}`,
        boxShadow: tokens.shadow16,
        borderRadius: tokens.borderRadiusXLarge,
        zIndex: 1000,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
    },
    tabContainer: {
        padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalNone}`,
        borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
        flexShrink: 0,
        overflowX: "auto",
        overflowY: "hidden",
        WebkitOverflowScrolling: "touch",
        scrollbarWidth: "none",
        "&::-webkit-scrollbar": { display: "none" },
        "@media (min-width: 640px)": {
            padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
            overflowX: "visible",
        },
    },
    tabList: {
        display: "flex",
        flexWrap: "nowrap",
        whiteSpace: "nowrap",
        paddingLeft: tokens.spacingHorizontalS,
        paddingRight: tokens.spacingHorizontalS,
    },
    scrollableContent: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        overscrollBehavior: "contain",
        padding: tokens.spacingVerticalS,
        "@media (min-width: 640px)": {
            padding: tokens.spacingVerticalM,
        },
    },
    noResults: {
        padding: tokens.spacingVerticalL,
        textAlign: "center",
        color: tokens.colorNeutralForeground2,
    },
    // Grids
    artistGrid: {
        display: "grid",
        gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
        gap: tokens.spacingHorizontalS,
        alignItems: "stretch",
        "@media (min-width: 480px)": {
            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
        },
        "@media (min-width: 640px)": {
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: tokens.spacingHorizontalM,
        },
    },
    albumGrid: {
        display: "grid",
        gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
        gap: tokens.spacingHorizontalS,
        alignItems: "stretch",
        "@media (min-width: 480px)": {
            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
        },
        "@media (min-width: 640px)": {
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: tokens.spacingHorizontalM,
        },
    },
    // Cards
    artistCard: {
        alignItems: "center",
        textAlign: "center",
        padding: tokens.spacingVerticalS,
        position: "relative",
        width: "100%",
        justifyContent: "space-between",
        "&:hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
    },
    artistPrimaryAction: {
        appearance: "none",
        border: "none",
        backgroundColor: "transparent",
        color: "inherit",
        font: "inherit",
        cursor: "pointer",
        width: "100%",
        padding: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: tokens.spacingVerticalS,
        borderRadius: tokens.borderRadiusMedium,
        ":focus-visible": {
            outlineStyle: "solid",
            outlineWidth: tokens.strokeWidthThick,
            outlineColor: tokens.colorBrandStroke1,
            outlineOffset: tokens.strokeWidthThin,
        },
    },
    artistCardActions: {
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        gap: tokens.spacingVerticalS,
        marginTop: tokens.spacingVerticalXS,
        width: "100%",
    },
    artistMonitorButton: {
        alignSelf: "center",
        minWidth: "120px",
    },
    // List Items
    listContainer: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXS,
    },
    detailedRow: {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) auto",
        gap: tokens.spacingHorizontalS,
        alignItems: "center",
        padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`,
        borderRadius: tokens.borderRadiusMedium,
        "&:hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
        "@media (min-width: 640px)": {
            gap: tokens.spacingHorizontalM,
            padding: tokens.spacingVerticalS,
        },
    },
    detailedPrimaryAction: {
        appearance: "none",
        border: "none",
        backgroundColor: "transparent",
        color: "inherit",
        font: "inherit",
        cursor: "pointer",
        minWidth: 0,
        padding: 0,
        display: "grid",
        gridTemplateColumns: "40px minmax(0, 1fr)",
        gap: tokens.spacingHorizontalS,
        alignItems: "center",
        textAlign: "left",
        borderRadius: tokens.borderRadiusMedium,
        ":focus-visible": {
            outlineStyle: "solid",
            outlineWidth: tokens.strokeWidthThick,
            outlineColor: tokens.colorBrandStroke1,
            outlineOffset: tokens.strokeWidthThin,
        },
        "@media (min-width: 640px)": {
            gridTemplateColumns: "48px 2fr 1.5fr",
            gap: tokens.spacingHorizontalM,
        },
    },
    detailedPrimaryActionVideo: {
        gridTemplateColumns: "60px minmax(0, 1fr)",
        "@media (min-width: 640px)": {
            gridTemplateColumns: "120px 2fr 1.5fr",
        },
    },
    gridResult: {
        display: "contents",
    },
    rowImageSquare: {
        width: "40px",
        height: "40px",
        borderRadius: tokens.borderRadiusSmall,
        objectFit: "cover",
        "@media (min-width: 640px)": {
            width: "48px",
            height: "48px",
        },
    },
    rowImageVideo: {
        width: "60px",
        aspectRatio: "16/9",
        borderRadius: tokens.borderRadiusSmall,
        objectFit: "cover",
        "@media (min-width: 640px)": {
            width: "120px",
            borderRadius: tokens.borderRadiusMedium,
        },
    },
    mobileHidden: {
        display: "none",
        "@media (min-width: 640px)": {
            display: "flex",
        },
    },
    desktopHidden: {
        display: "block",
        "@media (min-width: 640px)": {
            display: "none",
        },
    },
    itemInfo: {
        overflow: "hidden",
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
    },
    monitorIcon: {
        width: "16px",
        height: "16px",
        color: tokens.colorNeutralForeground2,
    },
    rowTitleText: {
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        fontWeight: tokens.fontWeightSemibold,
        fontSize: tokens.fontSizeBase200,
    },
    rowSubText: {
        color: tokens.colorNeutralForeground2,
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
    },
    artistSubtitle: {
        color: tokens.colorNeutralForeground2,
        display: "-webkit-box",
        overflow: "hidden",
        WebkitBoxOrient: "vertical",
        WebkitLineClamp: 2,
        whiteSpace: "normal",
        overflowWrap: "anywhere",
    },
    rowActionsContainer: {
        display: "flex",
        alignItems: "center",
        gap: tokens.spacingHorizontalS,
        justifySelf: "end",
        paddingLeft: tokens.spacingHorizontalS,
        borderLeft: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    rowExtraInfo: {
        color: tokens.colorNeutralForeground2,
    },
    monitorButton: {
        minWidth: "32px",
    },
    sectionTitle: {
        marginBottom: tokens.spacingVerticalS,
    },
    sectionSpacer: {
        marginTop: tokens.spacingVerticalL,
    },
    visuallyHidden: visuallyHiddenStyle,
});

type TabType = 'top' | 'artists' | 'albums' | 'tracks' | 'videos';

function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
        return false;
    }
    if (target.isContentEditable) {
        return true;
    }
    // jsdom leaves isContentEditable undefined; inspect the nearest attribute as fallback.
    if (typeof target.isContentEditable !== "boolean") {
        const editableAncestor = target.closest("[contenteditable]");
        if (editableAncestor) {
            const attr = editableAncestor.getAttribute("contenteditable")?.toLowerCase();
            if (attr === "" || attr === "true" || attr === "plaintext-only") {
                return true;
            }
        }
    }
    const tagName = target.tagName.toLowerCase();
    return tagName === "input" || tagName === "textarea" || tagName === "select";
}

interface GlobalSearchProps {
    initialQuery?: string;
}

const GlobalSearch = ({ initialQuery = "" }: GlobalSearchProps = {}) => {
    const { colors } = useUltraBlurContext();
    const { isDarkMode } = useTheme();
    const underline = useMemo(() => searchUnderlineGradient(colors, isDarkMode), [colors, isDarkMode]);
    const styles = useStyles();
    const [searchQuery, setSearchQuery] = useState(initialQuery.trim());
    const [isOpen, setIsOpen] = useState(false);
    const [activeTab, setActiveTab] = useState<TabType>('top');
    const { searchResults, isSearching, failedLegs, search, addItem, removeItem } = useSearch();
    const [processingItems, setProcessingItems] = useState<Set<string>>(new Set());
    const [downloadingItems, setDownloadingItems] = useState<Set<string>>(new Set());
    const [resultsLayout, setResultsLayout] = useState<{ maxHeight: number; top: number; left: number; width: number } | null>(null);
    const searchRef = useRef<HTMLDivElement>(null);
    const resultsRef = useRef<HTMLDivElement>(null);
    const resultsId = useId("global-search-results");
    const searchInputId = useId("global-search-input");
    const navigate = useNavigate();
    const location = useLocation();
    const { toast } = useToast();
    const { downloadingAlbums, downloadAlbum } = useAlbumDownload();
    const { addToQueue } = useQueueStatus();
    const searchActivityLabel = "Searching library...";

    useEffect(() => {
        setSearchQuery(initialQuery.trim());
    }, [initialQuery]);

    const focusSearchInput = useCallback(() => {
        searchRef.current?.querySelector("input")?.focus();
    }, []);

    // "Add an artist" elsewhere in the app starts here: this box searches the
    // MusicBrainz catalogue as well as the library.
    useEffect(() => {
        const handleGlobalKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented) {
                return;
            }
            const isSlashShortcut =
                event.key === "/" &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey &&
                !event.shiftKey &&
                !isEditableTarget(event.target);
            const isCommandKShortcut =
                (event.ctrlKey || event.metaKey) &&
                !event.altKey &&
                !event.shiftKey &&
                event.key.toLowerCase() === "k";
            if (!isSlashShortcut && !isCommandKShortcut) {
                return;
            }
            const input = searchRef.current?.querySelector("input");
            if (!input) {
                return;
            }
            event.preventDefault();
            input.focus();
        };

        window.addEventListener(OPEN_SEARCH_EVENT, focusSearchInput);
        window.addEventListener("keydown", handleGlobalKeyDown);
        return () => {
            window.removeEventListener(OPEN_SEARCH_EVENT, focusSearchInput);
            window.removeEventListener("keydown", handleGlobalKeyDown);
        };
    }, [focusSearchInput]);

    useEffect(() => {
        if (initialQuery.trim()) {
            return;
        }

        setSearchQuery("");
        setIsOpen(false);
    }, [initialQuery, location.pathname, location.search]);

    useEffect(() => {
        const debounceTimer = setTimeout(() => {
            if (searchQuery.length >= 2) {
                search(searchQuery);
                setIsOpen(true);
            } else {
                setIsOpen(false);
            }
        }, 300);
        return () => clearTimeout(debounceTimer);
    }, [searchQuery, search]);

    useEffect(() => {
        setActiveTab('top');
    }, [searchQuery]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (searchRef.current && !searchRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };
        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, []);

    useLayoutEffect(() => {
        if (!isOpen) {
            setResultsLayout(null);
            return;
        }

        const updateResultsLayout = () => {
            const host = searchRef.current;
            if (!host) {
                return;
            }

            const rect = host.getBoundingClientRect();
            const visualViewport = window.visualViewport;
            const viewportHeight = visualViewport?.height ?? window.innerHeight;
            const viewportWidth = visualViewport?.width ?? window.innerWidth;
            const viewportTop = visualViewport?.offsetTop ?? 0;
            const viewportLeft = visualViewport?.offsetLeft ?? 0;
            const viewportBottom = viewportTop + viewportHeight;
            const viewportRight = viewportLeft + viewportWidth;
            const viewportPadding = 8;
            const top = Math.max(
                viewportTop + viewportPadding,
                Math.floor(rect.bottom + 4)
            );
            const maxHeight = Math.max(160, Math.floor(viewportBottom - top - viewportPadding));
            const maxWidth = Math.max(180, Math.floor(viewportWidth - viewportPadding * 2));
            const width = viewportWidth < 640
                ? maxWidth
                : Math.max(180, Math.min(Math.ceil(rect.width), maxWidth));
            const unclampedLeft = Math.floor(rect.left);
            const left = viewportWidth < 640
                ? viewportLeft + viewportPadding
                : Math.min(
                    Math.max(viewportLeft + viewportPadding, unclampedLeft),
                    Math.max(viewportLeft + viewportPadding, viewportRight - viewportPadding - width)
                );

            setResultsLayout(prev => {
                if (
                    prev &&
                    prev.maxHeight === maxHeight &&
                    prev.top === top &&
                    prev.left === left &&
                    prev.width === width
                ) {
                    return prev;
                }

                return {
                    maxHeight,
                    top,
                    left,
                    width,
                };
            });
        };

        updateResultsLayout();

        const visualViewport = window.visualViewport;
        window.addEventListener("resize", updateResultsLayout);
        window.addEventListener("scroll", updateResultsLayout, true);
        visualViewport?.addEventListener("resize", updateResultsLayout);
        visualViewport?.addEventListener("scroll", updateResultsLayout);

        return () => {
            window.removeEventListener("resize", updateResultsLayout);
            window.removeEventListener("scroll", updateResultsLayout, true);
            visualViewport?.removeEventListener("resize", updateResultsLayout);
            visualViewport?.removeEventListener("scroll", updateResultsLayout);
        };
    }, [isOpen]);

    const handleItemClick = async (item: SearchResultItem) => {
        if (item.type === 'artist') {
            navigate(`/artist/${item.providerId}`);
        } else if (item.type === 'album') {
            navigateToAlbum(navigate, item.providerId);
        } else if (item.type === 'video') {
            if (!item.inLibrary) {
                setProcessingItems(prev => new Set(prev).add(item.providerId));
                try {
                    await addItem(item);
                } finally {
                    setProcessingItems(prev => {
                        const next = new Set(prev);
                        next.delete(item.providerId);
                        return next;
                    });
                }
                setIsOpen(false);
                return;
            }
            navigateToVideo(navigate, item.id);
        } else if (item.type === 'track') {
            try {
                const track = await api.getTrack(item.providerId) as { album_id?: string | number | null; albumId?: string | number | null; album?: { id?: string | number | null } | null };
                const albumId = String(track?.album_id ?? track?.albumId ?? track?.album?.id ?? '').trim();
                if (albumId) {
                    navigateToAlbumTrack(navigate, albumId, item.providerId);
                }
            } catch {
                // If track detail lookup fails, keep the current page instead of navigating incorrectly.
            }
        }
        setIsOpen(false);
    };

    const handleToggleItem = async (item: SearchResultItem, e: React.MouseEvent) => {
        e.stopPropagation();
        setProcessingItems(prev => new Set(prev).add(item.providerId));
        try {
            if (item.type === "artist") {
                if (item.monitored) await removeItem(item, AUTOMATIC_ARTIST_LIBRARY_SCOPE);
                else await addItem(item, AUTOMATIC_ARTIST_LIBRARY_SCOPE, "all");
            } else {
                // This button toggles monitoring for an item already in the library.
                if (item.monitored) await removeItem(item);
                else await addItem(item);
            }
        } finally {
            setProcessingItems(prev => {
                const next = new Set(prev);
                next.delete(item.providerId);
                return next;
            });
        }
    };

    const handleDownloadItem = async (item: SearchResultItem, e: React.MouseEvent) => {
        e.stopPropagation();

        if (item.type === "album") {
            await downloadAlbum(item.providerId, item.name);
            return;
        }

        setDownloadingItems(prev => new Set(prev).add(item.providerId));
        try {
            await addToQueue(null, item.type, item.providerId, {
                successTitle: "Added to queue",
                successDescription: `${item.name} will be downloaded shortly`,
                payload: {
                    ...(item.type === "video"
                        ? { canonicalRecordingId: item.id }
                        : {}),
                    providerId: item.providerId,
                    title: item.name,
                    artist: item.subtitle,
                    cover: item.imageId ?? null,
                },
            });
        } catch (error) {
            console.error("Error adding to queue:", error);
            toast({
                title: "Failed to add to queue",
                description: "Please try again",
                variant: "destructive",
            });
        } finally {
            setDownloadingItems(prev => {
                const next = new Set(prev);
                next.delete(item.providerId);
                return next;
            });
        }
    };

    // --- Render Helpers ---

    const renderEmpty = () => (
        <div className={styles.noResults}>
            {`No results found for "${searchQuery}".`}
        </div>
    );

    const failureMessage = (legs: SearchLeg[]) => legs.includes('library')
        ? legs.includes('catalog')
            ? "Search failed. Neither your library nor the music catalog answered."
            : "Library search failed. Catalog results are shown."
        : "The music catalog is unavailable. Only library results are shown.";

    const retryButton = (
        <Button appearance="secondary" size="small" onClick={() => search(searchQuery.trim())}>Retry</Button>
    );

    const renderMonitorButton = (
        item: SearchResultItem,
        options: { size?: "small" | "medium"; showLabel?: boolean } = {},
    ) => {
        const isProcessing = processingItems.has(item.providerId);
        const isMonitored = Boolean(item.monitored);
        const label = isMonitored ? "Unmonitor" : item.type === "artist" ? "Add" : "Monitor";

        return (
            <Button
                appearance={isMonitored ? "secondary" : "primary"}
                size={options.size}
                icon={isProcessing
                    ? <Spinner size="tiny" />
                    : isMonitored
                        ? <EyeOff24 className={styles.monitorIcon} />
                        : <Add24 />}
                onClick={(e) => handleToggleItem(item, e)}
                disabled={isProcessing}
                title={label}
                aria-label={`${label} ${item.name}`}
                className={mergeClasses(styles.monitorButton, options.showLabel ? styles.artistMonitorButton : undefined)}
            >
                {options.showLabel ? (isProcessing ? "Updating..." : label) : null}
            </Button>
        );
    };

    const renderGridItem = (item: SearchResultItem, type: 'artist' | 'album') => {
        const subtitle = item.subtitle?.split('·').slice(1).join(' · ').trim() || item.subtitle;

        if (type === "album") {
            return (
                <div key={item.providerId} className={styles.gridResult} data-search-result>
                    <MediaCard
                        onClick={() => handleItemClick(item)}
                        imageUrl={mediaCoverSrc(item)}
                        alt={item.name}
                        title={item.name}
                        subtitle={subtitle}
                    />
                </div>
            );
        }

        return (
            <Card
                key={item.providerId}
                className={styles.artistCard}
                data-search-result
            >
                <button
                    type="button"
                    className={styles.artistPrimaryAction}
                    onClick={() => handleItemClick(item)}
                    aria-label={`Select artist ${item.name}`}
                >
                    <Avatar
                        image={{ src: mediaCoverSrc(item) ?? undefined }}
                        name={item.name}
                        size={96}
                        shape="circular"
                    />

                    <div className={styles.itemInfo}>
                        <Text weight="semibold" wrap={false} align="center" size={200}>
                            {item.name}
                        </Text>
                        {subtitle && (
                            <Caption1 className={styles.artistSubtitle}>
                                {subtitle}
                            </Caption1>
                        )}
                    </div>
                </button>

                <div className={styles.artistCardActions}>
                    {renderMonitorButton(item, { size: "small", showLabel: true })}
                </div>
            </Card>
        );
    };

    const renderDetailedRow = (item: SearchResultItem) => {
        const isDownloading = downloadingItems.has(item.providerId) || downloadingAlbums.has(item.providerId);
        const isVideo = item.type === 'video';
        const canDownload = item.type === 'track' || item.type === 'album' || item.type === 'video';
        const downloadDisabled = isDownloading;

        // Parse subtitle for parts: "Type · Artist · Info" -> ["Type", "Artist", "Info"]
        const parts = item.subtitle?.split('·').map(s => s.trim()) || [];
        const artistName = parts[1] || "";
        const extraInfo = item.type === "artist" ? "" : parts[2] || ""; // Duration or Year
        const imageUrl = isVideo ? mediaCoverProxySrc(item) : mediaCoverSrc(item);

        return (
            <div
                key={item.providerId}
                className={styles.detailedRow}
                data-search-result
            >
                <button
                    type="button"
                    className={mergeClasses(
                        styles.detailedPrimaryAction,
                        isVideo ? styles.detailedPrimaryActionVideo : undefined,
                    )}
                    onClick={() => handleItemClick(item)}
                    aria-label={`Select ${item.type} ${item.name}`}
                >
                    {/* Without artwork: initials for a person, a note for music. */}
                    <Avatar
                        image={imageUrl ? { src: imageUrl } : undefined}
                        name={item.type === "artist" ? item.name : undefined}
                        icon={isVideo ? <Video20Regular /> : <MusicNote220Regular />}
                        aria-hidden="true"
                        shape="square"
                        size={isVideo ? 48 : 40}
                        className={isVideo ? styles.rowImageVideo : styles.rowImageSquare}
                    />

                    <div className={styles.itemInfo}>
                        <Body1 className={styles.rowTitleText}>
                            {item.name}
                        </Body1>
                        <Caption1 className={mergeClasses(styles.desktopHidden, styles.rowSubText)}>
                            {artistName}
                        </Caption1>
                    </div>

                    <div className={mergeClasses(styles.itemInfo, styles.mobileHidden)}>
                        <Caption1 className={styles.rowSubText}>
                            {artistName}
                        </Caption1>
                    </div>
                </button>

                {/* Duration/Year & Actions */}
                <div className={styles.rowActionsContainer}>
                    <Caption1 className={styles.rowExtraInfo}>{extraInfo}</Caption1>
                    {canDownload && (
                        <Tooltip content={`Download ${item.name}`} relationship="label">
                            <Button
                                appearance="subtle"
                                aria-label={`Download ${item.name}`}
                                icon={isDownloading ? <Spinner size="tiny" /> : <ArrowDownload24 />}
                                onClick={(e) => handleDownloadItem(item, e)}
                                disabled={downloadDisabled}
                            />
                        </Tooltip>
                    )}
                    {item.type !== "track" ? renderMonitorButton(item) : null}
                </div>
            </div>
        );
    };

    const renderContent = () => {
        const hasResults = searchResults.artists.length > 0 || searchResults.albums.length > 0 || searchResults.tracks.length > 0 || searchResults.videos.length > 0;

        // Search is indeterminate; avoid implying a particular result shape.
        if (!hasResults && isSearching) {
            return (
                <div className={styles.noResults}>
                    <Spinner size="medium" label={searchActivityLabel} />
                </div>
            );
        }

        if (!hasResults) {
            if (failedLegs.length === 0) return renderEmpty();
            return (
                <ErrorState
                    title={failedLegs.includes('library') ? "Search failed" : "Music catalog unavailable"}
                    description={failedLegs.includes('library')
                        ? failureMessage(failedLegs)
                        : `Your library has no match for "${searchQuery}", and the music catalog could not be reached.`}
                    minHeight="auto"
                    actions={retryButton}
                />
            );
        }

        const { topResult } = searchResults;
        const topSections = [
            { title: "Albums", items: searchResults.albums },
            { title: "Tracks", items: searchResults.tracks },
            { title: "Artists", items: searchResults.artists },
            { title: "Videos", items: searchResults.videos },
        ].map(({ title, items }) => ({
            title,
            items: items.filter((item) => item !== topResult).slice(0, 3),
        })).filter(({ items }) => items.length > 0);

        return (
            <div className={styles.scrollableContent}>
                {failedLegs.length > 0 && (
                    <MessageBar intent="warning" layout="multiline">
                        <MessageBarBody>{failureMessage(failedLegs)}</MessageBarBody>
                        <MessageBarActions>{retryButton}</MessageBarActions>
                    </MessageBar>
                )}
                {isSearching && (
                    <div style={{ display: 'flex', justifyContent: 'center', paddingBottom: tokens.spacingVerticalS }}>
                        <Spinner size="small" label={searchActivityLabel} />
                    </div>
                )}

                {activeTab === 'top' && topResult && (
                    <div className={styles.listContainer}>
                        <Subtitle2 className={styles.sectionTitle}>Top result</Subtitle2>
                        {renderDetailedRow(topResult)}
                        {topSections.map(({ title, items }) => (
                            <Fragment key={title}>
                                <div className={styles.sectionSpacer} />
                                <Subtitle2 className={styles.sectionTitle}>{title}</Subtitle2>
                                {items.map(renderDetailedRow)}
                            </Fragment>
                        ))}
                    </div>
                )}

                {activeTab === 'artists' && (
                    searchResults.artists.length > 0 ? (
                        <div className={styles.artistGrid}>
                            {searchResults.artists.map(item => renderGridItem(item, 'artist'))}
                        </div>
                    ) : (
                        <div className={styles.noResults}>No artists found</div>
                    )
                )}

                {activeTab === 'albums' && (
                    searchResults.albums.length > 0 ? (
                        <div className={styles.albumGrid}>
                            {searchResults.albums.map(item => renderGridItem(item, 'album'))}
                        </div>
                    ) : (
                        <div className={styles.noResults}>No albums found</div>
                    )
                )}

                {activeTab === 'tracks' && (
                    searchResults.tracks.length > 0 ? (
                        <div className={styles.listContainer}>
                            {searchResults.tracks.map(renderDetailedRow)}
                        </div>
                    ) : (
                        <div className={styles.noResults}>No tracks found</div>
                    )
                )}

                {activeTab === 'videos' && (
                    searchResults.videos.length > 0 ? (
                        <div className={styles.listContainer}>
                            {searchResults.videos.map(renderDetailedRow)}
                        </div>
                    ) : (
                        <div className={styles.noResults}>No videos found</div>
                    )
                )}
            </div>
        );
    };

    // Combobox with a dialog popup: arrows move real focus between each
    // result's primary action, so the row's own buttons keep working.
    const resultPrimaryActions = () => Array.from(
        resultsRef.current?.querySelectorAll<HTMLElement>("[data-search-result]") ?? [],
        (entry) => entry.querySelector<HTMLElement>("button, a[href]"),
    ).filter((action): action is HTMLElement => action !== null);
    const handleResultsKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
        if (event.key === "Escape") {
            event.preventDefault();
            focusSearchInput();
            return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const actions = resultPrimaryActions();
        const current = actions.findIndex((action) => action.closest("[data-search-result]")?.contains(event.target as Node));
        if (current === -1) return;
        event.preventDefault();
        const next = current + (event.key === "ArrowDown" ? 1 : -1);
        if (next < 0) {
            focusSearchInput();
        } else {
            actions[Math.min(next, actions.length - 1)].focus();
        }
    };

    return (
        <div ref={searchRef} className={styles.container}>
            <Label htmlFor={searchInputId} className={styles.visuallyHidden}>
                Search artists, albums, tracks, or videos
            </Label>
            <SearchBox
                id={searchInputId}
                name="global-search"
                placeholder="Search or add music…"
                dismiss={{ "aria-label": "Clear search" }}
                value={searchQuery}
                onChange={(_e, data) => setSearchQuery(data.value)}
                role="combobox"
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                aria-controls={isOpen ? resultsId : undefined}
                aria-autocomplete="list"
                aria-keyshortcuts="/ Control+k"
                onKeyDown={(e) => {
                    if (e.key === 'Escape' && isOpen) {
                        e.preventDefault();
                        setIsOpen(false);
                        return;
                    }
                    if (e.key === 'ArrowDown' && isOpen) {
                        const first = resultPrimaryActions()[0];
                        if (first) {
                            e.preventDefault();
                            first.focus();
                        }
                        return;
                    }
                    if (e.key === 'Enter') {
                        if (!searchQuery.trim()) return;
                        if (searchResults.topResult) {
                            void handleItemClick(searchResults.topResult);
                            return;
                        }
                        search(searchQuery.trim());
                        setIsOpen(true);
                    }
                }}
                onFocus={() => {
                    if (searchQuery) setIsOpen(true);
                }}
                className={mergeClasses(styles.searchBox, isOpen ? styles.searchBoxOpen : undefined)}
                style={{ "--dg-search-underline-gradient": underline } as React.CSSProperties}
            />

            {isOpen && (
                <Card
                    {...acrylicTransientAttribute}
                    ref={resultsRef}
                    id={resultsId}
                    className={styles.resultsContainer}
                    role="dialog"
                    aria-label="Search results"
                    onKeyDown={handleResultsKeyDown}
                    style={resultsLayout
                        ? {
                            top: `${resultsLayout.top}px`,
                            left: `${resultsLayout.left}px`,
                            width: `${resultsLayout.width}px`,
                            maxHeight: `${resultsLayout.maxHeight}px`,
                        }
                        : { visibility: "hidden" }}
                >
                    <div className={styles.tabContainer}>
                        <TabList
                            selectedValue={activeTab}
                            onTabSelect={(_, data) => setActiveTab(data.value as TabType)}
                            appearance="subtle"
                            className={styles.tabList}
                        >
                            <Tab value="top">Top</Tab>
                            <Tab value="artists">Artists</Tab>
                            <Tab value="albums">Albums</Tab>
                            <Tab value="tracks">Tracks</Tab>
                            <Tab value="videos">Videos</Tab>
                        </TabList>
                    </div>
                    {renderContent()}
                </Card>
            )}
        </div>
    );
};

export default GlobalSearch;
