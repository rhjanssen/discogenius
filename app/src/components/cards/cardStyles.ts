/**
 * Shared card styles used across Library, ArtistPage, and AlbumPage.
 * Single source of truth for card visual design.
 */
import { makeStyles, tokens } from "@fluentui/react-components";
import { pageMarginCssVariable } from "@/components/ui/sharedLayoutStyles";
import { onArtworkControlStyles } from "@/theme/materials";
import { materialTokens } from "@/theme/theme";

export const useCardStyles = makeStyles({
    // Card container
    card: {
        position: "relative",
        display: "flex",
        flexDirection: "column",
        boxSizing: "border-box",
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
        ...onArtworkControlStyles,
    },
    selectionIndicatorSelected: {
        color: tokens.colorBrandForeground1,
        backgroundColor: tokens.colorNeutralBackground1,
        "&:hover": { backgroundColor: tokens.colorNeutralBackground1Hover },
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
        ...onArtworkControlStyles,
        border: "none",
        padding: 0,
    },

    completion: {
        position: "absolute",
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 1,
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
    },
});

/** Cards in a row, by the width the page has beside the navigation pane. */
const cardColumnSteps = { 520: 4, 720: 5, 900: 6, 1120: 7, 1400: 8, 1760: 9, 2000: 10, 2400: 12, 2800: 14, 3200: 16 };
const cardGap = tokens.spacingHorizontalM;
const cardGapCompact = tokens.spacingHorizontalS;

const cardColumnStyles = {
    "--dg-card-columns": "3",
    "--dg-card-gap": cardGapCompact,
    gap: "var(--dg-card-gap)",
    ...Object.fromEntries(Object.entries(cardColumnSteps).map(([width, columns]) => [
        `@container (min-width: ${width}px)`,
        { "--dg-card-columns": String(columns), "--dg-card-gap": columns > 4 ? cardGap : cardGapCompact },
    ])),
};

/** Shared responsive grid layout for card lists */
export const useGridStyles = makeStyles({
    grid: {
        ...cardColumnStyles,
        display: "grid",
        gridTemplateColumns: "repeat(var(--dg-card-columns), minmax(0, 1fr))",
        width: "100%",
    },
    // As wide as the page with its margins, so the next card shows in the
    // margin while every card is as wide as in the grid. `100cqi` resolves
    // against `main`'s content box (not the bled border box), matching grid.
    // A phone's margin is too narrow for that: there it cuts the third card.
    carousel: {
        ...cardColumnStyles,
        "--dg-card-columns": "2.6",
        display: "flex",
        marginInline: `calc(-1 * var(${pageMarginCssVariable}, 0px))`,
        paddingInline: `var(${pageMarginCssVariable}, 0px)`,
        scrollPaddingInline: `var(${pageMarginCssVariable}, 0px)`,
        overflowX: "auto",
        scrollBehavior: "smooth",
        "@media (prefers-reduced-motion: reduce)": { scrollBehavior: "auto" },
        paddingBottom: tokens.spacingVerticalS,
        // Mandatory snapping would pull a long jump back to the nearest mounted card.
        scrollSnapType: "x proximity",
        "& > *": {
            scrollSnapAlign: "start",
            width: "calc((100cqi - (var(--dg-card-columns) - 1) * var(--dg-card-gap)) / var(--dg-card-columns))",
            flexShrink: 0,
        },
        // Hide scrollbar
        scrollbarWidth: "none",
        "&::-webkit-scrollbar": {
            display: "none",
        },
    },
});
