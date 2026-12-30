import { createLightTheme, createDarkTheme } from "@fluentui/react-components";
import type { Theme, BrandVariants } from "@fluentui/react-components";
import { getBrandTokensFromPalette, hex_to_LCH, LCH_to_hex } from "@/theme/fluentThemeDesigner";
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
    fillCard: "--dg-fill-card",
    fillCardSecondary: "--dg-fill-card-secondary",
    fillCardTertiary: "--dg-fill-card-tertiary",
    fillSubtleHover: "--dg-fill-subtle-hover",
    fillSubtlePressed: "--dg-fill-subtle-pressed",
    fillSelected: "--dg-fill-selected",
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
 * thin.
 *
 * Chrome (nav pane, header, player bar) has no tint: that is what lifts a
 * flyout off it. It is the base under `paneLuminosityOpacity` of the base
 * colour. Header and player bar also have content scrolling beneath them, which
 * shows for 1 - `chromeBaseOpacity`. The pane has only the base there (no blur and no filter), so it is gated over the base and the UltraBlur wash,
 * not over arbitrary content.
 *
 * Light keeps WinUI's plain recipe at 89 % rather than 85 %: at 85 %
 * Foreground3 over a black poster measures 4.09:1, at 89 % 4.51:1
 * (`ultraBlurContrast.test.ts`).
 */
export const acrylicRecipe = {
    light: {
        tint: "#FCFCFC", tintOpacity: 0, luminosityOpacity: 0.89, chromeBaseOpacity: 0.92, paneLuminosityOpacity: 0.5, fallback: "#F9F9F9",
        backdrop: { contrast: 1, brightness: 1, saturate: 1.25 },
    },
    dark: {
        tint: "#2C2C2C", tintOpacity: 0.15, luminosityOpacity: 0.38, chromeBaseOpacity: 0.7, paneLuminosityOpacity: 0.5, fallback: "#2C2C2C",
        backdrop: { contrast: 0.5, brightness: 0.35, saturate: 3 },
    },
} as const;

export const acrylicBlurRadius = "30px";
export const acrylicFilterVariable = "--dg-material-acrylic-filter";
export const chromeBaseOpacityVariable = "--dg-material-chrome-base-opacity";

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
    const base = mode === "dark" ? "#161616" : "#F3F3F3";
    const shared = {
        fillSmoke: fill("#000000", 0.3),
        strokeSurface: fill("#757575", 0.4),
        acrylicLuminosity: fill(acrylic.tint, acrylic.luminosityOpacity),
        fillBase: fill(base),
        acrylicPaneLuminosity: fill(base, acrylic.paneLuminosityOpacity),
        acrylicTint: fill(acrylic.tint, acrylic.tintOpacity),
        acrylicFallback: fill(acrylic.fallback),
    };
    if (mode === "dark") {
        return {
            ...shared,
            fillSolidBase: fill("#202020"),
            // WinUI's #3A3A3A at 30 % is as light on the neutral base, but greys the colours of artwork.
            fillLayer: fill("#FFFFFF", 0.05),
            fillCard: fill("#FFFFFF", 0.05),
            fillCardSecondary: fill("#FFFFFF", 0.03),
            fillCardTertiary: fill("#FFFFFF", 0.07),
            fillSubtleHover: fill("#FFFFFF", 0.06),
            fillSubtlePressed: fill("#FFFFFF", 0.04),
            fillSelected: fill("#FFFFFF", 0.14),
            fillLayerOnAcrylic: fill("#FFFFFF", 0.035),
            fillControl: fill("#FFFFFF", 0.06),
            fillControlHover: fill("#FFFFFF", 0.09),
            fillControlPressed: fill("#FFFFFF", 0.04),
            // WinUI strokes dark cards in black, which only shows on a tinted base.
            strokeCard: fill("#FFFFFF", 0.07),
            strokeFlyout: fill("#000000", 0.2),
        };
    }
    return {
        ...shared,
        fillSolidBase: fill("#F3F3F3"),
        fillLayer: fill("#FFFFFF", 0.5),
        fillCard: fill("#FFFFFF", 0.7),
        fillCardSecondary: fill("#F6F6F6", 0.5),
        fillCardTertiary: fill("#FFFFFF"),
        fillSubtleHover: fill("#000000", 0.037),
        fillSubtlePressed: fill("#000000", 0.024),
        fillSelected: fill("#000000", 0.08),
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

/** Fills that let the base show through; reduced transparency flattens them onto the base. */
const translucentFills: MaterialToken[] = [
    "fillLayer", "fillCard", "fillCardSecondary", "fillCardTertiary", "fillLayerOnAcrylic",
    "fillControl", "fillControlHover", "fillControlPressed", "fillSelected",
];

/**
 * The `:root` rule for one theme. Under `prefers-reduced-transparency` each
 * translucent fill becomes the colour it already shows over the base,
 * so hierarchy is kept without anything showing through.
 */
export function buildMaterialCss(mode: "light" | "dark"): string {
    const palette = getMaterialPalette(mode);
    const base = palette.fillBase.color;
    const declare = (entries: [MaterialToken, string][]) =>
        entries.map(([key, value]) => `${materialVariables[key]}:${value};`).join("");
    const all = declare((Object.keys(palette) as MaterialToken[]).map((key) => [key, fillCss(palette[key])]));
    const solid = declare([
        ...translucentFills.map((key): [MaterialToken, string] => [key, compositeFill(palette[key], base)]),
        ["acrylicLuminosity", palette.acrylicFallback.color],
        ["acrylicPaneLuminosity", base],
        ["acrylicTint", "transparent"],
    ]);
    return `:root{${all}${acrylicFilterVariable}:${acrylicBackdropFilter(mode)};${chromeBaseOpacityVariable}:${acrylicRecipe[mode].chromeBaseOpacity};}@media (prefers-reduced-transparency: reduce){:root{${solid}${chromeBaseOpacityVariable}:1;}}`;
}

const ACRYLIC_NOISE_OPACITY = 0.02;
const WCAG_UI_CONTRAST = 3;
const WCAG_TEXT_CONTRAST = 4.5;

// Extreme UltraBlur wash pixels across all hues from renderUltraBlurBitmap
// (dark hue 285 -> lum 0.0372; light hue 35 -> lum 0.6251). Guarded across
// all hues and palettes by ultraBlurContrast.test.ts.
const WORST_ULTRABLUR_WASH = {
    dark: "#133179",
    light: "#E1CACA",
} as const;

const DARK_BRAND_STEPS = [110, 120, 130, 140, 150, 160] as const;
const LIGHT_BRAND_STEPS = [80, 70, 60, 50, 40, 30, 20, 10] as const;

function channelLuminance(channel: number): number {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
    const { r, g, b } = hexToRgb(hex);
    return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(a: string, b: string): number {
    const lumA = relativeLuminance(a);
    const lumB = relativeLuminance(b);
    return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

function worstChromeSurface(mode: "light" | "dark", palette: Record<MaterialToken, MaterialFill>): string {
    const content = mode === "dark" ? "#FFFFFF" : "#000000";
    const underPane = compositeFill({ color: WORST_ULTRABLUR_WASH[mode], alpha: acrylicRecipe[mode].chromeBaseOpacity }, content);
    const chrome = compositeFill(palette.acrylicPaneLuminosity, underPane);
    return compositeFill({ color: content, alpha: ACRYLIC_NOISE_OPACITY }, chrome);
}

function pickBrandStepIndex<const Steps extends readonly (keyof BrandVariants)[]>(
    brand: BrandVariants,
    steps: Steps,
    surfaces: string[],
    onBrand: string,
): number {
    const index = steps.findIndex((step) =>
        contrastRatio(brand[step], onBrand) >= WCAG_TEXT_CONTRAST
        && surfaces.every((surface) => contrastRatio(brand[step], surface) >= WCAG_UI_CONTRAST));
    return index >= 0 ? index : 0;
}

/**
 * Status colours as one calm family, as Sonarr's redesign has them: coral,
 * amber and green of about the same lightness and chroma. Fluent's own are far
 * more saturated, and its warning is nearly its error red and our logo orange.
 * Lightness, and with it contrast, stays Fluent's. Only the dark theme's solid
 * fills go up, because the text on them is black here.
 */
const STATUS_FAMILIES = [
    { tokens: /^color(PaletteRed|StatusDanger)/, hue: 28, maxChroma: 52 },
    { tokens: /^color(PaletteDarkOrange|PaletteYellow|StatusWarning)/, hue: 76, maxChroma: 58 },
    { tokens: /^color(PaletteGreen|StatusSuccess)/, hue: 155, maxChroma: 42 },
];
const DARK_FILL_LIFT = 12;
const DARK_MAX_LIGHTNESS = 82;
/** For text on the light base (#F3F3F3 rather than Fluent's white) and white text on a fill. */
const LIGHT_MAX_LIGHTNESS = 46;
/** Yellow fills have dark text in both themes. */
const LIGHT_CONTRAST_TOKENS = /Foreground\d$|(?<!Yellow)Background3$/;

function statusColors(theme: Theme, mode: "light" | "dark"): Partial<Theme> {
    return Object.fromEntries(Object.entries(theme).flatMap(([token, value]) => {
        const family = STATUS_FAMILIES.find(({ tokens }) => tokens.test(token));
        if (!family) return [];
        const [lightness, chroma] = hex_to_LCH(String(value));
        const lifted = mode === "light" ? Math.min(lightness, LIGHT_CONTRAST_TOKENS.test(token) ? LIGHT_MAX_LIGHTNESS : 100)
            : Math.min(DARK_MAX_LIGHTNESS, lightness + (token.includes("Background3") ? DARK_FILL_LIFT : 0));
        return [[token, LCH_to_hex([lifted, Math.min(chroma, family.maxChroma), family.hue])]];
    }));
}

// Keep Fluent's distinct text, fill and interaction steps. Making all of them
// the bright logo color drops white button labels below readable contrast.
// Light brand text sits on the neutral base (#F3F3F3) and translucent cards,
// not only on white, so it takes one step darker than Fluent's brand[80].
// Secondary text sits on UltraBlur rather than on flat grey, so it takes
// WinUI's TextFillColorSecondary, which is stronger than Fluent web's step 3.
export function createDiscogeniusTheme(brand: BrandVariants, mode: "light" | "dark"): Theme {
    const palette = getMaterialPalette(mode);
    // Fluent web paints a hovered, pressed or selected element in flat grey. It
    // keeps showing the surface below it here, a step lighter or darker.
    const states = {
        colorNeutralBackground1Hover: fillCss(palette.fillSubtleHover),
        colorNeutralBackground1Pressed: fillCss(palette.fillSubtlePressed),
        colorNeutralBackground1Selected: fillCss(palette.fillSelected),
        colorSubtleBackgroundHover: fillCss(palette.fillSubtleHover),
        colorSubtleBackgroundPressed: fillCss(palette.fillSubtlePressed),
        colorSubtleBackgroundSelected: fillCss(palette.fillSelected),
    };
    const chromeWorst = worstChromeSurface(mode, palette);
    if (mode === "light") {
        const base = createLightTheme(brand);
        const index = pickBrandStepIndex(
            brand,
            LIGHT_BRAND_STEPS,
            [WORST_ULTRABLUR_WASH.light, chromeWorst, base.colorNeutralStroke2],
            base.colorNeutralForegroundOnBrand,
        );
        const step = (offset: number) => brand[LIGHT_BRAND_STEPS[Math.min(index + offset, LIGHT_BRAND_STEPS.length - 1)]];
        return {
            ...base,
            ...statusColors(base, mode),
            ...states,
            ...(index > 0 ? {
                colorBrandBackground: step(0),
                colorBrandBackgroundHover: step(1),
                colorBrandBackgroundSelected: step(2),
                colorBrandBackgroundPressed: step(3),
                colorCompoundBrandBackground: step(0),
                colorCompoundBrandBackgroundHover: step(1),
                colorCompoundBrandBackgroundPressed: step(2),
            } : {}),
            colorBrandForeground1: brand[70],
            colorNeutralForeground3: "#5C5C5C",
            colorNeutralBackground3: rgba("#000000", 0.04),
            colorNeutralBackground4: rgba("#000000", 0.06),
            colorNeutralBackground6: rgba("#000000", 0.09),
        };
    }
    const base = createDarkTheme(brand);
    const index = pickBrandStepIndex(
        brand,
        DARK_BRAND_STEPS,
        [WORST_ULTRABLUR_WASH.dark, chromeWorst, base.colorNeutralStroke2],
        "#000000",
    );
    const step = (offset: number) => brand[DARK_BRAND_STEPS[Math.min(index + offset, DARK_BRAND_STEPS.length - 1)]];
    return {
        ...base,
        ...statusColors(base, mode),
        ...states,
        colorBrandForeground1: brand[140],
        colorBrandForeground2: brand[140],
        // WinUI's dark accent fill: light, with black text. Fluent web keeps it
        // dark (brand[70]), which disappears into an UltraBlur wash of the same hue.
        // Pick the first step keeping 3:1 over UltraBlur, Acrylic chrome, and the
        // SeekBar track so reds do not turn salmon unnecessarily.
        colorBrandBackground: step(0),
        colorBrandBackgroundHover: step(1),
        colorBrandBackgroundPressed: step(0),
        colorBrandBackgroundSelected: step(0),
        colorNeutralForegroundOnBrand: "#000000",
        colorCompoundBrandBackground: step(0),
        colorCompoundBrandBackgroundHover: step(1),
        colorCompoundBrandBackgroundPressed: step(0),
        colorNeutralForeground3: "#C5C5C5",
        // Fluent web makes nested surfaces darker, which reads as black holes on
        // UltraBlur. WinUI makes them lighter: its card and subtle fills.
        colorNeutralBackground3: rgba("#FFFFFF", 0.07),
        colorNeutralBackground4: rgba("#FFFFFF", 0.09),
        colorNeutralBackground6: rgba("#FFFFFF", 0.12),
        colorNeutralBackgroundDisabled: rgba("#FFFFFF", 0.04),
    };
}

const VIVID_LIGHTNESS = 50;
const VIVID_CHROMA = 60;

/**
 * The accent ramp of an artwork colour. A shadow or a highlight of a colour has
 * little chroma left, which makes every step of its ramp grey: it is taken back
 * to mid lightness first, with the chroma it would have there.
 */
export function getArtworkBrand(hex: string): BrandVariants {
    const [lightness, chroma, hue] = hex_to_LCH(hex);
    const room = Math.max(1, Math.min(lightness, 100 - lightness));
    const vivid = Math.max(chroma, Math.min(VIVID_CHROMA, chroma * Math.max(1, VIVID_LIGHTNESS / room)));
    return getBrandTokensFromPalette(LCH_to_hex([VIVID_LIGHTNESS, vivid, hue]));
}

const artworkThemeCache = new Map<string, { light: Theme; dark: Theme }>();

/** The themes with an artwork colour as accent; null when it is not a colour. */
export function artworkThemes(keyColor: string): { light: Theme; dark: Theme } | null {
    const hex = keyColor.startsWith("#") ? keyColor : `#${keyColor}`;
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
    const cached = artworkThemeCache.get(hex);
    if (cached) return cached;
    const brand = getArtworkBrand(hex);
    const themes = { light: createDiscogeniusTheme(brand, "light"), dark: createDiscogeniusTheme(brand, "dark") };
    artworkThemeCache.set(hex, themes);
    return themes;
}

/** The accent colours a user can choose from: those of the logo. */
export const accentColors = {
    orange: { label: "Orange", swatch: discogeniusLogoColor.Orange, brand: discogeniusOrangeTheme },
    purple: { label: "Purple", swatch: discogeniusLogoColor.Purple, brand: discogeniusPurpleTheme },
    blue: { label: "Blue", swatch: discogeniusLogoColor.Blue, brand: discogeniusBlueTheme },
    teal: { label: "Teal", swatch: discogeniusLogoColor.Teal, brand: discogeniusTealTheme },
} as const satisfies Record<string, { label: string; swatch: string; brand: BrandVariants }>;

export type AccentColor = keyof typeof accentColors;

/** The line under the active search box: the colours of the artwork, or else those of the logo. */
export function searchUnderlineGradient(artwork: UltraBlurColors | null, isDarkMode: boolean): string {
    const mode = isDarkMode ? "dark" : "light";
    const { teal, blue, purple, orange } = accentColors;
    const themes = artwork
        ? [artwork.topLeft, artwork.topRight, artwork.bottomRight, artwork.bottomLeft].map((color) => artworkThemes(color)?.[mode])
        : [teal, blue, purple, orange].map(({ brand }) => createDiscogeniusTheme(brand, mode));
    return `linear-gradient(90deg, ${themes.map((theme) => theme?.colorCompoundBrandBackground ?? "transparent").join(", ")})`;
}
export const defaultAccentColor: AccentColor = "orange";
