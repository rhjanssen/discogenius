/**
 * Shared card styles used across Library, ArtistPage, and AlbumPage.
 * Single source of truth for card visual design.
 */
import { makeStyles, tokens } from "@fluentui/react-components";
import { materialTokens } from "@/theme/theme";

export const useCardStyles = makeStyles({
    // Card container
    card: {
        position: "relative",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        // WinUI card: translucent so the base tint (neutral or UltraBlur) shows.
        backgroundColor: materialTokens.fillCard,
        border: `${tokens.strokeWidthThin} solid ${materialTokens.strokeCard}`,
        borderRadius: tokens.borderRadiusMedium,
        overflow: "hidden",
        cursor: "default",
        boxShadow: tokens.shadow2,
        transitionProperty: "background-color, border-color, box-shadow, transform",
        transitionDuration: tokens.durationFast,
        transitionTimingFunction: tokens.curveEasyEase,
        padding: tokens.spacingVerticalNone,
        // Drop Fluent Card's default 12px row-gap; cardContent's own (symmetric)
        // padding owns the image→text spacing, so the gap isn't double-counted
        // on top.
        gap: tokens.spacingVerticalNone,
        minWidth: 0,
        width: "100%",
        maxWidth: "100%",
        "@media (prefers-reduced-motion: reduce)": {
            transitionDuration: "0.01ms",
        },
        "@media (forced-colors: active)": {
            backgroundColor: "Canvas",
            border: "1px solid CanvasText",
            boxShadow: "none",
        },
    },

    // Mini card variant (e.g. compact cards) — less visual weight
    cardMini: {
        position: "relative",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        backgroundColor: materialTokens.fillCard,
        border: `${tokens.strokeWidthThin} solid ${materialTokens.strokeCard}`,
        borderRadius: tokens.borderRadiusMedium,
        overflow: "hidden",
        cursor: "default",
        boxShadow: tokens.shadow2,
        transitionProperty: "background-color, border-color, box-shadow, transform",
        transitionDuration: tokens.durationFast,
        transitionTimingFunction: tokens.curveEasyEase,
        padding: tokens.spacingVerticalNone,
        gap: tokens.spacingVerticalNone,
        minWidth: 0,
        width: "100%",
        maxWidth: "100%",
        "@media (prefers-reduced-motion: reduce)": {
            transitionDuration: "0.01ms",
        },
        "@media (forced-colors: active)": {
            backgroundColor: "Canvas",
            border: "1px solid CanvasText",
            boxShadow: "none",
        },
    },

    cardInteractive: {
        cursor: "pointer",
        "&:hover": {
            boxShadow: tokens.shadow8,
            backgroundColor: materialTokens.fillCardTertiary,
            transform: "translateY(-2px)",
        },
        "&:active": {
            boxShadow: tokens.shadow4,
            transform: "translateY(0)",
        },
        "@media (prefers-reduced-motion: reduce)": {
            transform: "none",
            "&:hover": { transform: "none" },
        },
    },

    // Image preview area (1:1 aspect ratio)
    cardPreview: {
        position: "relative",
        aspectRatio: "1/1",
        width: "100%",
        backgroundColor: tokens.colorNeutralBackground3,
        margin: tokens.spacingVerticalNone,
        padding: tokens.spacingVerticalNone,
        overflow: "hidden",
    },

    // Video preview area (16:9). Thumbs use object-fit: cover so taller
    // landscapes (e.g. 3:2) fill width and crop top/bottom.
    videoPreview: {
        position: "relative",
        aspectRatio: "16/9",
        width: "100%",
        backgroundColor: tokens.colorNeutralBackground3,
        margin: tokens.spacingVerticalNone,
        padding: tokens.spacingVerticalNone,
        overflow: "hidden",
    },

    // Image within card preview
    cardImage: {
        width: "100%",
        height: "100%",
        objectFit: "cover",
        display: "block",
        borderRadius: tokens.borderRadiusNone,
        transition: `opacity ${tokens.durationNormal} ${tokens.curveEasyEase}`,
        "@media (prefers-reduced-motion: reduce)": {
            transitionDuration: "0.01ms",
        },
    },

    cardImageLoading: {
        opacity: 0,
    },

    imagePlaceholderLayer: {
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: tokens.colorNeutralBackground3,
        color: tokens.colorNeutralForeground4,
        fontSize: tokens.fontSizeHero900,
        fontWeight: tokens.fontWeightBold,
        "& > svg": {
            width: "48px",
            height: "48px",
        },
    },

    // Text content below the preview. Even vertical padding — the card carries
    // no row-gap of its own (see `card`/`cardMini`), so this single token sets
    // both the image→title and info→edge spacing symmetrically.
    cardContent: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalXXS,
        padding: `${tokens.spacingVerticalSNudge} ${tokens.spacingHorizontalS}`,
    },

    // Title row (title + badges)
    cardTitleRow: {
        display: "flex",
        alignItems: "center",
        gap: tokens.spacingHorizontalXS,
    },

    // Truncated title text
    cardTitle: {
        flex: 1,
        minWidth: 0,
        fontSize: tokens.fontSizeBase300,
        fontWeight: tokens.fontWeightSemibold,
        color: tokens.colorNeutralForeground1,
        lineHeight: tokens.lineHeightBase300,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },

    cardPrimaryAction: {
        position: "static",
        display: "block",
        width: "100%",
        padding: 0,
        border: 0,
        backgroundColor: "transparent",
        color: "inherit",
        font: "inherit",
        textAlign: "left",
        textDecorationLine: "none",
        cursor: "pointer",
        "&::after": {
            content: '""',
            position: "absolute",
            // Extend the native title action over the card without making the
            // Card itself interactive. Overlay controls sit above this layer.
            inset: 0,
            zIndex: 1,
        },
        "&:focus-visible": {
            outline: `2px solid ${tokens.colorStrokeFocus2}`,
            outlineOffset: "2px",
            borderRadius: tokens.borderRadiusSmall,
        },
        "@media (forced-colors: active)": {
            color: "LinkText",
        },
    },

    // Center-aligned title (for artist cards in related sections)
    cardTitleCenter: {
        flex: 1,
        minWidth: 0,
        fontSize: tokens.fontSizeBase300,
        fontWeight: tokens.fontWeightSemibold,
        color: tokens.colorNeutralForeground1,
        lineHeight: tokens.lineHeightBase300,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        textAlign: "center",
    },

    // Subtitle text
    cardSubtitle: {
        fontSize: tokens.fontSizeBase200,
        color: tokens.colorNeutralForeground3,
        lineHeight: tokens.lineHeightBase200,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },

    // Explicit badge positioning in title row
    explicitBadge: {
        marginLeft: "auto",
        flexShrink: 0,
    },

    // Quality badge overlay — top-left on desktop cards only. Mobile grids are
    // tight enough that provider/quality chips crowd the artwork.
    qualityBadge: {
        display: "none",
        "@media (min-width: 768px)": {
            position: "absolute",
            top: tokens.spacingVerticalS,
            left: tokens.spacingHorizontalS,
            bottom: "auto",
            zIndex: 2,
            display: "flex",
            alignItems: "flex-start",
            flexWrap: "wrap",
            columnGap: tokens.spacingHorizontalXXS,
            rowGap: tokens.spacingVerticalXXS,
            maxWidth: `calc(100% - ${tokens.spacingHorizontalXXL})`,
        },
    },
    qualityBadgeWithSelection: {
        // Selection checkbox owns the top-left corner; park quality under it.
        top: "40px",
    },

    selectionIndicator: {
        position: "absolute",
        top: tokens.spacingVerticalS,
        left: tokens.spacingHorizontalS,
        zIndex: 4,
        width: "24px",
        height: "24px",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 0,
        border: "none",
        borderRadius: tokens.borderRadiusCircular,
        backgroundColor: `color-mix(in srgb, ${tokens.colorNeutralBackground1} 82%, transparent)`,
        color: tokens.colorNeutralForegroundInverted,
        cursor: "pointer",
        "&:hover": {
            color: tokens.colorBrandForeground1,
            backgroundColor: tokens.colorNeutralBackground1Hover,
        },
    },
    selectionIndicatorSelected: {
        color: tokens.colorBrandForeground1,
        "&:hover": {
            color: tokens.colorNeutralForegroundInverted,
        },
    },

    // Monitor indicator overlay (bottom-right of preview)
    monitorIndicator: {
        position: "absolute",
        bottom: tokens.spacingVerticalS,
        right: tokens.spacingHorizontalS,
        zIndex: 4,
        width: "24px",
        height: "24px",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: tokens.borderRadiusCircular,
        backgroundColor: tokens.colorNeutralBackgroundAlpha,
        border: "none",
        padding: 0,
        cursor: "pointer",
    },

    // Status badge overlay (top-right of preview)
    statusBadge: {
        position: "absolute",
        top: tokens.spacingVerticalS,
        right: tokens.spacingHorizontalS,
        zIndex: 2,
        pointerEvents: "none",
    },

    bottomLeftBadge: {
        position: "absolute",
        bottom: tokens.spacingVerticalS,
        left: tokens.spacingHorizontalS,
        zIndex: 2,
        pointerEvents: "none",
    },

    // Monitor icon styles
    monitorIcon: {
        width: "16px",
        height: "16px",
        color: tokens.colorNeutralForeground2,
    },
    monitorIconMuted: {
        width: "16px",
        height: "16px",
        color: tokens.colorNeutralForegroundDisabled,
    },

    // Placeholder background and initial
});

/** Shared responsive grid layout for card lists */
export const useGridStyles = makeStyles({
    grid: {
        display: "grid",
        gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
        gap: tokens.spacingHorizontalS,
        width: "100%",
        "@media (min-width: 640px)": {
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: tokens.spacingHorizontalM,
        },
        "@media (min-width: 900px)": {
            gridTemplateColumns: "repeat(6, minmax(0, 1fr))",
        },
    },
    carousel: {
        display: "flex",
        gap: tokens.spacingHorizontalS,
        overflowX: "auto",
        scrollBehavior: "smooth",
        "@media (prefers-reduced-motion: reduce)": { scrollBehavior: "auto" },
        paddingBottom: tokens.spacingVerticalS,
        // Mandatory snapping would pull a long jump back to the nearest mounted card.
        scrollSnapType: "x proximity",
        // Mirror the grid's column sizing so a card is the exact same width in both
        // views — 3-up on mobile, 4-up ≥640px, 6-up ≥900px — with matching gaps.
        // Cards beyond the visible count overflow into the horizontal scroll.
        "& > *": {
            scrollSnapAlign: "start",
            width: `calc((100% - 2 * ${tokens.spacingHorizontalS}) / 3)`,
            flexShrink: 0,
        },
        "@media (min-width: 640px)": {
            gap: tokens.spacingHorizontalM,
            "& > *": {
                width: `calc((100% - 3 * ${tokens.spacingHorizontalM}) / 4)`,
            },
        },
        "@media (min-width: 900px)": {
            "& > *": {
                width: `calc((100% - 5 * ${tokens.spacingHorizontalM}) / 6)`,
            },
        },
        // Hide scrollbar
        scrollbarWidth: "none",
        "&::-webkit-scrollbar": {
            display: "none",
        },
    },
});
