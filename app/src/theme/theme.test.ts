import { describe, expect, it } from "vitest";
import { hex_to_LCH } from "./fluentThemeDesigner/palettes";
import {
  buildMaterialCss,
  compositeFill,
  createDiscogeniusTheme,
  getMaterialPalette,
  discogeniusAccentKeys,
  discogeniusAuxiliaryThemes,
  discogeniusOrangeTheme,
  getDiscogeniusAccentTokens,
} from "./theme";

function relativeLuminance(hex: string): number {
  const channels = hex
    .replace("#", "")
    .match(/.{2}/g)
    ?.map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) => channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4);

  if (!channels || channels.length !== 3) throw new Error(`Expected a six-digit hex color, received ${hex}`);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground: string, background: string): number {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Discogenius theme semantics", () => {
  it.each(["light", "dark"] as const)("keeps %s brand labels readable for every accent and button state", mode => {
    for (const brand of Object.values(discogeniusAuxiliaryThemes)) {
      const theme = createDiscogeniusTheme(brand, mode);
      for (const background of [theme.colorBrandBackground, theme.colorBrandBackgroundHover, theme.colorBrandBackgroundPressed, theme.colorBrandBackgroundSelected]) {
        expect(contrastRatio(theme.colorNeutralForegroundOnBrand, background)).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(theme.colorBrandForeground1, theme.colorNeutralBackground1)).toBeGreaterThanOrEqual(4.5);
      // The neutral base, the content layer, cards and a hovered poster.
      const palette = getMaterialPalette(mode);
      const layer = compositeFill(palette.fillLayer, palette.fillBase.color);
      const card = compositeFill(palette.fillCard, layer);
      const hoveredPoster = compositeFill(palette.fillCardTertiary, layer);
      const listContainer = compositeFill(palette.fillCardSecondary, layer);
      for (const surface of [palette.fillBase.color, layer, card, listContainer, hoveredPoster]) {
        expect(contrastRatio(theme.colorBrandForeground1, surface), `${theme.colorBrandForeground1} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("uses brand-text tokens for accent icons and tint-badge polarity for type chips", () => {
    const lightAccents = getDiscogeniusAccentTokens("light");
    const darkAccents = getDiscogeniusAccentTokens("dark");
    const lightTheme = createDiscogeniusTheme(discogeniusOrangeTheme, "light");
    const darkTheme = createDiscogeniusTheme(discogeniusOrangeTheme, "dark");

    expect(lightAccents.artists.foreground).toBe(lightTheme.colorBrandForeground1);
    expect(darkAccents.artists.foreground).toBe(darkTheme.colorBrandForeground1);
    expect(lightAccents.artists.badgeForeground).toBe(lightTheme.colorBrandForeground2);
    expect(lightAccents.artists.badgeBackground).toBe(lightTheme.colorBrandBackground2);
    expect(darkAccents.artists.badgeForeground).toBe(darkTheme.colorBrandForeground2);
    expect(darkAccents.artists.badgeBackground).toBe(darkTheme.colorBrandBackground2);

    for (const accent of discogeniusAccentKeys) {
      const light = createDiscogeniusTheme(discogeniusAuxiliaryThemes[accent], "light");
      const dark = createDiscogeniusTheme(discogeniusAuxiliaryThemes[accent], "dark");
      expect(lightAccents[accent].foreground).toBe(light.colorBrandForeground1);
      expect(darkAccents[accent].foreground).toBe(dark.colorBrandForeground1);
      expect(contrastRatio(darkAccents[accent].foreground, dark.colorNeutralBackground1)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(lightAccents[accent].badgeForeground, lightAccents[accent].badgeBackground)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(darkAccents[accent].badgeForeground, darkAccents[accent].badgeBackground)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps dark brand text readable on the page", () => {
    const theme = createDiscogeniusTheme(discogeniusOrangeTheme, "dark");
    expect(contrastRatio(theme.colorBrandForeground1, theme.colorNeutralBackground1)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["light", "dark"] as const)("shows in %s that a filled button is pointed at and pressed", (mode) => {
    const theme = createDiscogeniusTheme(discogeniusOrangeTheme, mode);
    expect(theme.colorBrandBackgroundPressed).not.toBe(theme.colorBrandBackgroundHover);
    expect(theme.colorBrandBackgroundHover).not.toBe(theme.colorBrandBackground);
  });
});

describe("material custom properties", () => {
  const declarations = (css: string) =>
    Object.fromEntries([...css.matchAll(/(--dg-[\w-]+):([^;]+);/g)].map((match) => [match[1], match[2]]));

  it("emits the spec's WinUI fills per theme", () => {
    const [dark] = buildMaterialCss("dark").split("@media");
    const [light] = buildMaterialCss("light").split("@media");
    expect(declarations(dark)).toMatchObject({
      "--dg-fill-base": "#161616",
      "--dg-fill-layer": "rgba(58, 58, 58, 0.3)",
      "--dg-fill-card": "rgba(255, 255, 255, 0.05)",
      "--dg-fill-card-secondary": "rgba(255, 255, 255, 0.03)",
      "--dg-fill-smoke": "rgba(0, 0, 0, 0.3)",
      "--dg-stroke-card": "rgba(255, 255, 255, 0.07)",
      "--dg-stroke-surface": "rgba(117, 117, 117, 0.4)",
      "--dg-material-acrylic-luminosity": "rgba(44, 44, 44, 0.38)",
      "--dg-material-acrylic-pane-luminosity": "rgba(22, 22, 22, 0.5)",
      "--dg-material-acrylic-filter": "blur(30px) contrast(50%) brightness(35%) saturate(300%)",
    });
    expect(declarations(light)).toMatchObject({
      "--dg-fill-base": "#F3F3F3",
      "--dg-fill-layer": "rgba(255, 255, 255, 0.5)",
      "--dg-fill-card": "rgba(255, 255, 255, 0.7)",
      "--dg-fill-card-secondary": "rgba(246, 246, 246, 0.5)",
      "--dg-material-acrylic-luminosity": "rgba(252, 252, 252, 0.89)",
      "--dg-material-acrylic-pane-luminosity": "rgba(243, 243, 243, 0.5)",
      "--dg-material-acrylic-filter": "blur(30px) saturate(125%)",
    });
  });

  it("flattens every translucent fill onto the base under reduced transparency", () => {
    const [, reduced] = buildMaterialCss("dark").split("@media (prefers-reduced-transparency: reduce)");
    expect(declarations(reduced)).toMatchObject({
      // #FFFFFF at 5 % over #161616.
      "--dg-fill-card": "#222222",
      // #3A3A3A at 30 % over #161616.
      "--dg-fill-layer": "#212121",
      "--dg-material-acrylic-luminosity": "#2C2C2C",
      "--dg-material-acrylic-pane-luminosity": "#161616",
      "--dg-material-acrylic-tint": "transparent",
    });
    for (const value of Object.values(declarations(reduced))) expect(value).not.toMatch(/rgba/);
  });

  it.each(["light", "dark"] as const)("keeps %s status colours readable and as strong as each other", (mode) => {
    const theme = createDiscogeniusTheme(discogeniusOrangeTheme, mode);
    const base = getMaterialPalette(mode).fillBase.color;
    for (const text of [theme.colorPaletteRedForeground1, theme.colorPaletteGreenForeground1, theme.colorPaletteYellowForeground2, theme.colorStatusWarningForeground3]) {
      expect(contrastRatio(text, base), `${text} on ${base}`).toBeGreaterThanOrEqual(4.5);
    }
    const fills = [theme.colorPaletteRedBackground3, theme.colorPaletteGreenBackground3, theme.colorPaletteDarkOrangeBackground3];
    for (const fill of fills) {
      expect(contrastRatio(fill, base), `${fill} on ${base}`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(theme.colorNeutralForegroundOnBrand, fill), `text on ${fill}`).toBeGreaterThanOrEqual(4.5);
    }
    const lightness = fills.map((fill) => hex_to_LCH(fill)[0]);
    expect(Math.max(...lightness) - Math.min(...lightness)).toBeLessThan(8);
  });
});
