import { createLightTheme, createDarkTheme } from "@fluentui/react-components";
import type { Theme, BrandVariants } from "@fluentui/react-components";
import { hexToRgb, rgba } from "@/ultrablur/color";
import type { UltraBlurColors } from "@/ultrablur/colors";

export const discogeniusLogoColor = {
    Orange: "#fc7134",
    Purple: "#8532ce",
    Teal: "#00bddf",
    Blue: "#2353ca"
} as const;

export const discogeniusOrangeTheme: BrandVariants = {
    10: "#070200",
    20: "#271100",
    30: "#421800",
    40: "#581d00",
    50: "#6e2800",
    60: "#943800",
    70: "#ba4a00",
    80: "#c45100",
    90: "#db6413",
    100: "#ef772c",
    110: "#f98747",
    120: "#ff9b69",
    130: "#ffb695",
    140: "#ffcbb4",
    150: "#ffddcf",
    160: "#ffece4"
};

export const discogeniusPurpleTheme: BrandVariants = {
    10: "#0a000f",
    20: "#280547",
    30: "#400274",
    40: "#51068e",
    50: "#6111a5",
    60: "#711fb9",
    70: "#812ecb",
    80: "#913ed9",
    90: "#9f4fe5",
    100: "#ad61ed",
    110: "#ba73f4",
    120: "#c686fa",
    130: "#d299fe",
    140: "#dcacff",
    150: "#e5c0ff",
    160: "#eed4ff",
};

export const discogeniusBlueTheme: BrandVariants = {
    10: "#030210",
    20: "#001648",
    30: "#00266c",
    40: "#003186",
    50: "#003ca0",
    60: "#0248bc",
    70: "#2654cc",
    80: "#3f62d9",
    90: "#556fe4",
    100: "#6a7ded",
    110: "#7e8cf3",
    120: "#929bf8",
    130: "#a4aafc",
    140: "#b7baff",
    150: "#c9caff",
    160: "#dadaff",
};

export const discogeniusTealTheme: BrandVariants = {
    10: "#000406",
    20: "#001d24",
    30: "#002f39",
    40: "#003c49",
    50: "#004958",
    60: "#005768",
    70: "#006679",
    80: "#00748a",
    90: "#00839c",
    100: "#0092ad",
    110: "#00a2c0",
    120: "#00b2d2",
    130: "#19c2e4",
    140: "#51cfef",
    150: "#7fdcf6",
    160: "#a9e8fb",
};

export const discogeniusAccentKeyColor = {
    artists: discogeniusLogoColor.Orange,
    albums: discogeniusLogoColor.Purple,
    tracks: discogeniusLogoColor.Blue,
    videos: discogeniusLogoColor.Teal,
} as const;

export type DiscogeniusAccentKey = keyof typeof discogeniusAccentKeyColor;

export const discogeniusAuxiliaryThemes: Record<DiscogeniusAccentKey, BrandVariants> = {
    artists: discogeniusOrangeTheme,
    albums: discogeniusPurpleTheme,
    tracks: discogeniusBlueTheme,
    videos: discogeniusTealTheme,
};

type DiscogeniusAccentTone = "foreground" | "background" | "badgeForeground" | "badgeBackground";

export type DiscogeniusAccentTokens = Record<DiscogeniusAccentKey, Record<DiscogeniusAccentTone, string>>;

export const discogeniusAccentKeys = ["artists", "albums", "tracks", "videos"] as const;

export function getDiscogeniusAccentTokens(mode: "light" | "dark"): DiscogeniusAccentTokens {
    return discogeniusAccentKeys.reduce((map, accent) => {
        const brand = discogeniusAuxiliaryThemes[accent];
        const theme = createDiscogeniusTheme(brand, mode);
        map[accent] = {
            // Icons / nav share the mode's brand rest step (light 100, dark 110).
            // Type badges keep Fluent tint polarity — light text on dark fill
            // in dark mode, dark text on light fill in light mode.
            foreground: theme.colorBrandForeground1,
            background: theme.colorBrandBackground2,
            badgeForeground: theme.colorBrandForeground2,
            badgeBackground: theme.colorBrandBackground2,
        };
        return map;
    }, {} as DiscogeniusAccentTokens);
}

export function getDiscogeniusAccentCssVariable(
    accent: DiscogeniusAccentKey,
    tone: DiscogeniusAccentTone = "foreground"
) {
    if (tone === "foreground") return `--dg-accent-${accent}`;
    if (tone === "background") return `--dg-accent-${accent}-background`;
    if (tone === "badgeForeground") return `--dg-accent-${accent}-badge-foreground`;
    return `--dg-accent-${accent}-badge-background`;
}

/**
 * Tidal quality badge colors - consistent with Tidal's UI
 * Used for QualityBadge component and file quality indicators
 */
export const tidalBadgeColor = {
    // Dark mode — dark fill + bright text (Tidal's canonical look).
    // Hi-Res / 24-bit (Gold/Yellow)
    YellowText: "#ffd432",
    YellowBackground: "#4d3c00",
    // Lossless / 16-bit (Teal/Blue)
    TealText: "#33ffee",
    TealBackground: "#004d46",
    // Spatial audio
    SpatialText: "#ffffff",
    SpatialBackground: "#0a0a0a",
} as const;

/**
 * Light-mode quality badge colours — soft coloured fill + dark text, so the
 * pills flip to "dark-on-light" in light mode instead of staying dark chips.
 */
export const tidalBadgeColorLight = {
    YellowText: "#5a4500",
    YellowBackground: "#ffe48a",
    TealText: "#00463f",
    TealBackground: "#9cefe4",
    SpatialText: "#111111",
    SpatialBackground: "#ededed",
} as const;

/**
 * Material fills from docs/design/materials-and-layering.md: WinUI 3
 * `Common_themeresources_any.xaml` values, emitted per theme as `--dg-*`
 * custom properties. Fluent v9 has no Mica, Layer, Card or Acrylic fills.
 */
export const materialVariables = {
    fillBase: "--dg-fill-base",
    fillLayer: "--dg-fill-layer",
    fillLayerAlt: "--dg-fill-layer-alt",
    fillCard: "--dg-fill-card",
    fillCardSecondary: "--dg-fill-card-secondary",
    fillCardTertiary: "--dg-fill-card-tertiary",
    fillSubtleHover: "--dg-fill-subtle-hover",
    fillSubtlePressed: "--dg-fill-subtle-pressed",
    fillLayerOnAcrylic: "--dg-fill-layer-on-acrylic",
    fillControl: "--dg-fill-control",
    fillControlHover: "--dg-fill-control-hover",
    fillControlPressed: "--dg-fill-control-pressed",
    fillSmoke: "--dg-fill-smoke",
    fillSolidBase: "--dg-fill-solid-base",
    acrylicLuminosity: "--dg-material-acrylic-luminosity",
    acrylicPaneLuminosity: "--dg-material-acrylic-pane-luminosity",
    acrylicTint: "--dg-material-acrylic-tint",
    acrylicFallback: "--dg-material-acrylic-fallback",
    strokeCard: "--dg-stroke-card",
    strokeSurface: "--dg-stroke-surface",
    strokeFlyout: "--dg-stroke-flyout",
} as const;

export type MaterialToken = keyof typeof materialVariables;

/** `var(--dg-…)` references for styles, as Fluent's `tokens`. */
export const materialTokens = Object.fromEntries(
    Object.entries(materialVariables).map(([key, name]) => [key, `var(${name})`]),
) as Record<MaterialToken, string>;

/** A fill as colour + alpha, so tests can composite it exactly as the browser does. */
export interface MaterialFill {
    color: string;
    alpha: number;
}

const fill = (color: string, alpha = 1): MaterialFill => ({ color, alpha });

/**
 * WinUI AcrylicInAppFillColorDefault. WinUI paints the luminosity layer with a
 * luminosity blend, which keeps the backdrop's hue. CSS cannot blend a layer
 * with the page from inside sticky chrome (the chrome is its own stacking
 * context, so the blend only sees itself), so `backdrop` filters do that work
 * instead: contrast and brightness pin the backdrop's luminance into a narrow
 * band and saturate gives back its hue. The luminosity fill on top can then be
 * thin. `paneLuminosityOpacity` is for chrome with only the base beneath it
 * (no blur and no filter), so it is gated over the base and the UltraBlur wash,
 * not over arbitrary content.
 *
 * Light keeps WinUI's plain recipe at 89 % rather than 85 %: at 85 %
 * Foreground3 over a black poster measures 4.09:1, at 89 % 4.51:1
 * (`ultraBlurContrast.test.ts`).
 */
export const acrylicRecipe = {
    light: {
        tint: "#FCFCFC", tintOpacity: 0, luminosityOpacity: 0.89, paneLuminosityOpacity: 0.5, fallback: "#F9F9F9",
        backdrop: { contrast: 1, brightness: 1, saturate: 1.25 },
    },
    dark: {
        tint: "#2C2C2C", tintOpacity: 0.15, luminosityOpacity: 0.38, paneLuminosityOpacity: 0.5, fallback: "#2C2C2C",
        backdrop: { contrast: 0.5, brightness: 0.35, saturate: 3 },
    },
} as const;

export const acrylicBlurRadius = "30px";
export const acrylicFilterVariable = "--dg-material-acrylic-filter";

/** The Acrylic `backdrop-filter` for one theme: blur, then the luminosity-pinning filters. */
export function acrylicBackdropFilter(mode: "light" | "dark"): string {
    const { contrast, brightness, saturate } = acrylicRecipe[mode].backdrop;
    const percent = (name: string, value: number) => (value === 1 ? [] : [`${name}(${Math.round(value * 100)}%)`]);
    return [
        `blur(${acrylicBlurRadius})`,
        ...percent("contrast", contrast),
        ...percent("brightness", brightness),
        ...percent("saturate", saturate),
    ].join(" ");
}

export function getMaterialPalette(mode: "light" | "dark"): Record<MaterialToken, MaterialFill> {
    const acrylic = acrylicRecipe[mode];
    const shared = {
        fillSmoke: fill("#000000", 0.3),
        strokeSurface: fill("#757575", 0.4),
        acrylicLuminosity: fill(acrylic.tint, acrylic.luminosityOpacity),
        acrylicPaneLuminosity: fill(acrylic.tint, acrylic.paneLuminosityOpacity),
        acrylicTint: fill(acrylic.tint, acrylic.tintOpacity),
        acrylicFallback: fill(acrylic.fallback),
    };
    if (mode === "dark") {
        return {
            ...shared,
            fillBase: fill("#202020"),
            fillSolidBase: fill("#202020"),
            fillLayer: fill("#3A3A3A", 0.3),
            fillLayerAlt: fill("#3A3A3A", 0.45),
            fillCard: fill("#FFFFFF", 0.05),
            fillCardSecondary: fill("#FFFFFF", 0.03),
            fillCardTertiary: fill("#FFFFFF", 0.07),
            fillSubtleHover: fill("#FFFFFF", 0.06),
            fillSubtlePressed: fill("#FFFFFF", 0.04),
            fillLayerOnAcrylic: fill("#FFFFFF", 0.035),
            fillControl: fill("#FFFFFF", 0.06),
            fillControlHover: fill("#FFFFFF", 0.09),
            fillControlPressed: fill("#FFFFFF", 0.04),
            strokeCard: fill("#000000", 0.1),
            strokeFlyout: fill("#000000", 0.2),
        };
    }
    return {
        ...shared,
        fillBase: fill("#F3F3F3"),
        fillSolidBase: fill("#F3F3F3"),
        fillLayer: fill("#FFFFFF", 0.5),
        fillLayerAlt: fill("#FFFFFF", 0.7),
        fillCard: fill("#FFFFFF", 0.7),
        fillCardSecondary: fill("#F6F6F6", 0.5),
        fillCardTertiary: fill("#FFFFFF"),
        fillSubtleHover: fill("#000000", 0.037),
        fillSubtlePressed: fill("#000000", 0.024),
        fillLayerOnAcrylic: fill("#FFFFFF", 0.25),
        fillControl: fill("#FFFFFF", 0.7),
        fillControlHover: fill("#F9F9F9", 0.5),
        fillControlPressed: fill("#F9F9F9", 0.3),
        strokeCard: fill("#000000", 0.06),
        strokeFlyout: fill("#000000", 0.06),
    };
}

/** Source-over compositing in sRGB, as browsers paint an rgba() fill. */
export function compositeFill(top: MaterialFill, bottom: string): string {
    const a = hexToRgb(top.color);
    const b = hexToRgb(bottom);
    const mix = (x: number, y: number) => Math.round(x * top.alpha + y * (1 - top.alpha)).toString(16).padStart(2, "0");
    return `#${mix(a.r, b.r)}${mix(a.g, b.g)}${mix(a.b, b.b)}`.toUpperCase();
}

const fillCss = ({ color, alpha }: MaterialFill) => (alpha === 1 ? color : rgba(color, alpha));

/** Fills that let the base show through; reduced transparency flattens them onto the solid base. */
const translucentFills: MaterialToken[] = [
    "fillLayer", "fillLayerAlt", "fillCard", "fillCardSecondary", "fillCardTertiary", "fillLayerOnAcrylic",
    "fillControl", "fillControlHover", "fillControlPressed",
];

/**
 * The `:root` rule for one theme. Under `prefers-reduced-transparency` each
 * translucent fill becomes the colour it already shows over the solid base,
 * so hierarchy is kept without anything showing through.
 */
export function buildMaterialCss(mode: "light" | "dark"): string {
    const palette = getMaterialPalette(mode);
    const base = palette.fillSolidBase.color;
    const declare = (entries: [MaterialToken, string][]) =>
        entries.map(([key, value]) => `${materialVariables[key]}:${value};`).join("");
    const all = declare((Object.keys(palette) as MaterialToken[]).map((key) => [key, fillCss(palette[key])]));
    const solid = declare([
        ...translucentFills.map((key): [MaterialToken, string] => [key, compositeFill(palette[key], base)]),
        ["acrylicLuminosity", palette.acrylicFallback.color],
        ["acrylicPaneLuminosity", palette.acrylicFallback.color],
        ["acrylicTint", "transparent"],
    ]);
    return `:root{${all}${acrylicFilterVariable}:${acrylicBackdropFilter(mode)};}@media (prefers-reduced-transparency: reduce){:root{${solid}}}`;
}

// Keep Fluent's distinct text, fill and interaction steps. Making all of them
// the bright logo color drops white button labels below readable contrast.
// Light brand text sits on the neutral base (#F3F3F3) and translucent cards,
// not only on white, so it takes one step darker than Fluent's brand[80].
// Secondary text sits on UltraBlur rather than on flat grey, so it takes
// WinUI's TextFillColorSecondary, which is stronger than Fluent web's step 3.
export function createDiscogeniusTheme(brand: BrandVariants, mode: "light" | "dark"): Theme {
    if (mode === "light") {
        return { ...createLightTheme(brand), colorBrandForeground1: brand[70], colorNeutralForeground3: "#5C5C5C" };
    }
    return {
        ...createDarkTheme(brand),
        colorBrandForeground1: brand[130],
        colorBrandForeground2: brand[140],
        colorNeutralForeground3: "#C5C5C5",
        // Fluent web makes nested surfaces darker, which reads as black holes on
        // UltraBlur. WinUI makes them lighter: its card and subtle fills.
        colorNeutralBackground3: rgba("#FFFFFF", 0.07),
        colorNeutralBackground4: rgba("#FFFFFF", 0.09),
        colorNeutralBackground6: rgba("#FFFFFF", 0.12),
        colorNeutralBackgroundDisabled: rgba("#FFFFFF", 0.04),
    };
}

/** The colours a user can choose from: an accent, and the UltraBlur a page without artwork of its own rests on. */
export const themeColors = {
    teal: {
        label: "Teal",
        swatch: discogeniusLogoColor.Teal,
        brand: discogeniusTealTheme,
        resting: { topLeft: "#24406B", topRight: "#1F5C84", bottomLeft: "#1C3558", bottomRight: "#17788C" },
    },
    blue: {
        label: "Blue",
        swatch: discogeniusLogoColor.Blue,
        brand: discogeniusBlueTheme,
        resting: { topLeft: "#2C3F86", topRight: "#2353CA", bottomLeft: "#28386B", bottomRight: "#3E4CA8" },
    },
    purple: {
        label: "Purple",
        swatch: discogeniusLogoColor.Purple,
        brand: discogeniusPurpleTheme,
        resting: { topLeft: "#4B3480", topRight: "#6B35A8", bottomLeft: "#3A2F66", bottomRight: "#7E3C8C" },
    },
    orange: {
        label: "Orange",
        swatch: discogeniusLogoColor.Orange,
        brand: discogeniusOrangeTheme,
        resting: { topLeft: "#6B3B2E", topRight: "#8F4A2A", bottomLeft: "#57342F", bottomRight: "#A8502E" },
    },
    grey: {
        label: "Grey",
        swatch: "#7A7A7A",
        brand: discogeniusTealTheme,
        resting: { topLeft: "#5E6063", topRight: "#6A6D70", bottomLeft: "#55575A", bottomRight: "#626567" },
    },
} as const satisfies Record<string, { label: string; swatch: string; brand: BrandVariants; resting: UltraBlurColors }>;

export type ThemeColor = keyof typeof themeColors;
export const defaultThemeColor: ThemeColor = "teal";
