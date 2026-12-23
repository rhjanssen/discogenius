import { useCallback, useEffect, useMemo, useState } from "react";
import { FluentProvider, createCSSRuleFromTheme } from "@fluentui/react-components";
import type { Theme, BrandVariants } from "@fluentui/react-components";
import {
    accentColors,
    buildMaterialCss,
    createDiscogeniusTheme,
    defaultAccentColor,
    discogeniusAccentKeys,
    getDiscogeniusAccentCssVariable,
    getDiscogeniusAccentTokens,
    type AccentColor,
} from "@/theme/theme";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { ThemeProviderContext, artworkColorChoices, type ArtworkColors, type ThemeMode, type ThemeProviderState } from "@/providers/themeContext";
import { getBrandTokensFromPalette } from "@/theme/fluentThemeDesigner";

/**
 * Cache generated brand ramps so we don't recalculate on every render.
 */
const brandThemeCache = new Map<string, { light: Theme; dark: Theme }>();

function buildBrandThemes(brand: BrandVariants): { light: Theme; dark: Theme } {
    return {
        light: createDiscogeniusTheme(brand, "light"),
        dark: createDiscogeniusTheme(brand, "dark"),
    };
}

function getOrCreateBrandThemes(keyColor: string): { light: Theme; dark: Theme } | null {
    const hex = keyColor.startsWith("#") ? keyColor : `#${keyColor}`;
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
    const cached = brandThemeCache.get(hex);
    if (cached) return cached;
    const brand = getBrandTokensFromPalette(hex);
    const themes = buildBrandThemes(brand);
    brandThemeCache.set(hex, themes);
    return themes;
}

/** A choice kept on this device; one that this version does not know becomes the default. */
function useStoredChoice<T extends string>(key: string, choices: readonly T[], fallback: T): [T, (value: T) => void] {
    const [value, setValue] = useState<T>(() => choices.find((choice) => choice === localStorage.getItem(key)) ?? fallback);
    return [value, (next: T) => {
        localStorage.setItem(key, next);
        setValue(next);
    }];
}

const accentColorKeys = Object.keys(accentColors) as AccentColor[];

type ThemeProviderProps = {
    children: React.ReactNode;
    defaultTheme?: ThemeMode;
    storageKey?: string;
};

export function FluentThemeProvider({
    children,
    defaultTheme = "system",
    storageKey = "discogenius-theme",
    ...props
}: ThemeProviderProps) {
    const [theme, setTheme] = useState<ThemeMode>(
        () => (localStorage.getItem(storageKey) as ThemeMode) || defaultTheme
    );
    const [accentColor, setAccentColor] = useStoredChoice("discogenius-accent-color", accentColorKeys, defaultAccentColor);
    const [artworkColors, setArtworkColors] = useStoredChoice<ArtworkColors>("discogenius-artwork-colors", artworkColorChoices, "pages");
    const [brandKeyColor, setBrandKeyColorRaw] = useState<string | null>(null);
    const setBrandKeyColor = useCallback((c: string | null) => setBrandKeyColorRaw(c), []);

    const systemPrefersDark = useMediaQuery("(prefers-color-scheme: dark)");
    const isDarkMode = theme === "dark" || (theme === "system" && systemPrefersDark);

    useEffect(() => {
        const root = window.document.documentElement;
        root.classList.remove("light", "dark");
        root.classList.add(isDarkMode ? "dark" : "light");
    }, [isDarkMode]);

    const accentTokens = useMemo(
        () => getDiscogeniusAccentTokens(isDarkMode ? "dark" : "light"),
        [isDarkMode]
    );

    const fluentTheme = useMemo(() => {
        const baseTheme = createDiscogeniusTheme(accentColors[accentColor].brand, isDarkMode ? "dark" : "light");
        if (!brandKeyColor) return baseTheme;
        const brandThemes = getOrCreateBrandThemes(brandKeyColor);
        if (!brandThemes) return baseTheme;
        const dynamicTheme = isDarkMode ? brandThemes.dark : brandThemes.light;
        // Merge: use dynamic brand tokens on top of the base neutral tokens
        return { ...baseTheme, ...dynamicTheme };
    }, [isDarkMode, accentColor, brandKeyColor]);

    const value: ThemeProviderState = {
        theme,
        setTheme: (theme: ThemeMode) => {
            localStorage.setItem(storageKey, theme);
            setTheme(theme);
        },
        isDarkMode,
        accentColor,
        setAccentColor,
        artworkColors,
        setArtworkColors,
        brandKeyColor,
        setBrandKeyColor,
    };

    useEffect(() => {
        const cssRule = createCSSRuleFromTheme(":root", fluentTheme) + buildMaterialCss(isDarkMode ? "dark" : "light");
        const styleId = "discogenius-fluent-theme";
        let styleTag = document.getElementById(styleId) as HTMLStyleElement | null;
        if (!styleTag) {
            styleTag = document.createElement("style");
            styleTag.id = styleId;
            document.head.appendChild(styleTag);
        }
        styleTag.textContent = cssRule;
    }, [fluentTheme, isDarkMode]);

    useEffect(() => {
        const root = document.documentElement;
        for (const accent of discogeniusAccentKeys) {
            root.style.setProperty(getDiscogeniusAccentCssVariable(accent), accentTokens[accent].foreground);
            root.style.setProperty(getDiscogeniusAccentCssVariable(accent, "background"), accentTokens[accent].background);
            root.style.setProperty(getDiscogeniusAccentCssVariable(accent, "badgeForeground"), accentTokens[accent].badgeForeground);
            root.style.setProperty(getDiscogeniusAccentCssVariable(accent, "badgeBackground"), accentTokens[accent].badgeBackground);
        }
    }, [accentTokens]);

    return (
        <ThemeProviderContext.Provider {...props} value={value}>
            <FluentProvider theme={fluentTheme}>{children}</FluentProvider>
        </ThemeProviderContext.Provider>
    );
}
