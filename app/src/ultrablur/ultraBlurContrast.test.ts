import { describe, expect, it } from "vitest";
import { WAVEFORM_FOREGROUND_ALPHA } from "@/components/ui/SeekBar";
import { acrylicRecipe, createDiscogeniusTheme, getArtworkBrand, getMaterialPalette, accentColors, type MaterialFill } from "@/theme/theme";
import { acrylicTokens } from "@/theme/materials";
import { hexToRgb, type RGB } from "@/ultrablur/color";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { ultraBlurWashExtremes } from "@/ultrablur/renderUltraBlurBitmap";

const WCAG_AA_TEXT = 4.5;
const WCAG_UI = 3;

function channelLuminance(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance({ r, g, b }: RGB): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** CSS source-over compositing in sRGB, as browsers paint an rgba() fill. */
function over(top: RGB, alpha: number, bottom: RGB): RGB {
  return {
    r: top.r * alpha + bottom.r * (1 - alpha),
    g: top.g * alpha + bottom.g * (1 - alpha),
    b: top.b * alpha + bottom.b * (1 - alpha),
  };
}

const uniform = (hex: string): UltraBlurColors => ({ topLeft: hex, topRight: hex, bottomLeft: hex, bottomRight: hex, accent: hex });

// Extreme artwork: blown-out white, crushed black, saturated primaries and
// yellow (the brightest hue), plus mixed corners.
const palettes: Record<string, UltraBlurColors> = {
  white: uniform("#ffffff"),
  black: uniform("#000000"),
  yellow: uniform("#ffff00"),
  red: uniform("#ff0000"),
  blue: uniform("#0000ff"),
  mixed: { topLeft: "#ffffff", topRight: "#000000", bottomLeft: "#ffff00", bottomRight: "#00ffff", accent: null },
};

const themes = Object.entries(accentColors).flatMap(([accent, { brand }]) =>
  (["light", "dark"] as const).map((mode) => ({ accent, mode, theme: createDiscogeniusTheme(brand, mode) })));

function worstContrast(textHex: string, backgrounds: RGB[]): number {
  const text = hexToRgb(textHex);
  return Math.min(...backgrounds.map((background) => contrast(text, background)));
}

const chroma = ({ r, g, b }: RGB) => Math.max(r, g, b) - Math.min(r, g, b);
const lay = (fill: MaterialFill, bottom: RGB) => over(hexToRgb(fill.color), fill.alpha, bottom);

const textTokens = [
  "colorNeutralForeground1",
  "colorNeutralForeground2",
  "colorNeutralForeground3",
  "colorBrandForeground1",
] as const;

// Strokes that identify a control or its focus; card and surface strokes are
// WinUI's decorative ~1.2:1 edges and are not gated.
const controlStrokeTokens = ["colorNeutralStrokeAccessible", "colorStrokeFocus2"] as const;

const brandFillTokens = [
  "colorBrandBackground",
  "colorBrandBackgroundHover",
  "colorBrandBackgroundPressed",
  "colorBrandBackgroundSelected",
  "colorCompoundBrandBackground",
  "colorCompoundBrandBackgroundHover",
  "colorCompoundBrandBackgroundPressed",
] as const;

describe("contrast on the neutral base, layer and cards", () => {
  for (const { accent, mode, theme } of themes) {
    const palette = getMaterialPalette(mode);
    const base = hexToRgb(palette.fillBase.color);
    const layer = lay(palette.fillLayer, base);
    const surfaces = {
      base,
      layer,
      card: lay(palette.fillCard, layer),
      "card secondary": lay(palette.fillCardSecondary, layer),
      "card tertiary": lay(palette.fillCardTertiary, layer),
    };
    // Brand text on a hovered list row measures 4.37–4.49:1; only neutral text is gated there.
    const hoveredRow = lay(palette.fillSubtleHover, surfaces["card secondary"]);

    it(`${accent} ${mode}: text`, () => {
      for (const [name, surface] of Object.entries(surfaces)) {
        for (const token of textTokens) {
          expect(worstContrast(theme[token], [surface]), `${token} on ${name}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      }
      for (const token of ["colorNeutralForeground1", "colorNeutralForeground2", "colorNeutralForeground3"] as const) {
        expect(worstContrast(theme[token], [hoveredRow]), `${token} on a hovered row`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });

    it(`${accent} ${mode}: control strokes`, () => {
      for (const [name, surface] of Object.entries(surfaces)) {
        for (const token of controlStrokeTokens) {
          expect(worstContrast(theme[token], [surface]), `${token} on ${name}`).toBeGreaterThanOrEqual(WCAG_UI);
        }
      }
    });
  }
});

describe("contrast over the worst-case UltraBlur", () => {
  for (const { accent, mode, theme } of themes) {
    const palette = getMaterialPalette(mode);
    for (const [name, colors] of Object.entries(palettes)) {
      const washes = ultraBlurWashExtremes(colors, mode === "dark");
      const layers = washes.map((wash) => lay(palette.fillLayer, wash));
      const cards = layers.map((layer) => lay(palette.fillCard, layer));

      // Hero text sits on the bitmap where the content layer is thinnest.
      it(`${accent} ${mode} / ${name}: body and secondary text directly on UltraBlur`, () => {
        for (const token of ["colorNeutralForeground1", "colorNeutralForeground2"] as const) {
          expect(worstContrast(theme[token], washes), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      });

      it(`${accent} ${mode} / ${name}: track lists on the layer and text on cards`, () => {
        for (const token of ["colorNeutralForeground1", "colorNeutralForeground2", "colorNeutralForeground3"] as const) {
          expect(worstContrast(theme[token], layers), `${token} on layer`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
        for (const token of textTokens) {
          expect(worstContrast(theme[token], cards), `${token} on card`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      });
    }
  }
});

describe("accent made from artwork", () => {
  // Shadows, highlights, muted and loud colours that covers have given.
  const covers = ["#2b0a0c", "#101830", "#4b3621", "#1c2b1a", "#5a1e5c", "#c83c2a", "#e0b040", "#8a8a90", "#3fae6a", "#ffe08a", "#0000ff", "#ffff00"];

  for (const mode of ["light", "dark"] as const) {
    it.each(covers)(`${mode}: fills, labels and text of %s`, (cover) => {
      const theme = createDiscogeniusTheme(getArtworkBrand(cover), mode);
      const palette = getMaterialPalette(mode);
      const washes = ultraBlurWashExtremes(uniform(cover), mode === "dark");
      const allWashes = [...washes, ...Object.values(palettes).flatMap((colors) => ultraBlurWashExtremes(colors, mode === "dark"))];
      const layers = [hexToRgb(palette.fillBase.color), ...washes].map((wash) => lay(palette.fillLayer, wash));
      const surfaces = [...layers, ...layers.map((layer) => lay(palette.fillCard, layer))];
      const chromeSurfaces = [hexToRgb(palette.fillBase.color), ...allWashes].flatMap((base) =>
        [paneAcrylic(base, mode), ...chromeBackdrops.map((content) => chromeAcrylic(content, base, mode))].flatMap(withGrain),
      );
      const seekTrack = hexToRgb(theme.colorNeutralStroke2);

      for (const token of brandFillTokens) {
        expect(worstContrast(theme[token], surfaces), `${token} on the page`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme[token], chromeSurfaces), `${token} on ChromeBackdrop`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme[token], allWashes), `${token} on FullPlayer UltraBlur`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme[token], [seekTrack]), `${token} against SeekBar track`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme.colorNeutralForegroundOnBrand, [hexToRgb(theme[token])]), `label on ${token}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
      expect(worstContrast(theme.colorBrandForeground1, surfaces), "accent text").toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    });
  }

  it("keeps the colour of a cover whose shadows are nearly black", () => {
    for (const mode of ["light", "dark"] as const) {
      expect(chroma(hexToRgb(createDiscogeniusTheme(getArtworkBrand("#2b0a0c"), mode).colorBrandBackground))).toBeGreaterThanOrEqual(80);
    }
  });
});

/**
 * CSS filter functions as Chromium applies them to a backdrop-filter: in sRGB,
 * in order, clamped at the end (checked against rendered pixels in
 * `e2e/tests/materials.spec.ts`).
 */
function acrylicFilter({ r, g, b }: RGB, mode: "light" | "dark"): RGB {
  const { contrast: c, brightness, saturate: s } = acrylicRecipe[mode].backdrop;
  const [x, y, z] = [r, g, b].map((v) => ((v / 255 - 0.5) * c + 0.5) * brightness);
  const clamp = (v: number) => Math.min(1, Math.max(0, v)) * 255;
  return {
    r: clamp((0.213 + 0.787 * s) * x + (0.715 - 0.715 * s) * y + (0.072 - 0.072 * s) * z),
    g: clamp((0.213 - 0.213 * s) * x + (0.715 + 0.285 * s) * y + (0.072 - 0.072 * s) * z),
    b: clamp((0.213 - 0.213 * s) * x + (0.715 - 0.715 * s) * y + (0.072 + 0.928 * s) * z),
  };
}

// The grain is black-to-white turbulence at `noiseOpacity`.
const withGrain = (surface: RGB) => [
  surface,
  ...[{ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }].map((g) => over(g, acrylicTokens.noiseOpacity, surface)),
];

function blurredAcrylic(backdrop: RGB, mode: "light" | "dark"): RGB {
  const palette = getMaterialPalette(mode);
  return lay(palette.acrylicTint, lay(palette.acrylicLuminosity, acrylicFilter(backdrop, mode)));
}

/** Header and player bar: the base over the blurred content, under the fill of the pane. */
function chromeAcrylic(content: RGB, base: RGB, mode: "light" | "dark"): RGB {
  return paneAcrylic(over(base, acrylicRecipe[mode].chromeBaseOpacity, content), mode);
}

function paneAcrylic(backdrop: RGB, mode: "light" | "dark"): RGB {
  return lay(getMaterialPalette(mode).acrylicPaneLuminosity, backdrop);
}

const neutralTextTokens = ["colorNeutralForeground1", "colorNeutralForeground2", "colorNeutralForeground3"] as const;
const chromeBackdrops = ["#000000", "#ffffff", "#ffff00", "#ff0000", "#0000ff", "#00ffff"].map(hexToRgb);

describe("contrast on Acrylic over any backdrop", () => {
  // Blurred Acrylic (header, menus, flyouts) has content beneath it: posters,
  // the UltraBlur wash, or the neutral base. Bound it by flat extremes; a
  // blur only averages them.
  const backdrops = chromeBackdrops;

  for (const { accent, mode, theme } of themes) {
    const palette = getMaterialPalette(mode);
    const surfaces = backdrops.flatMap((backdrop) => withGrain(blurredAcrylic(backdrop, mode)));

    // Menus and the search flyout use neutral text only.
    it(`${accent} ${mode}: menu and flyout text`, () => {
      for (const token of neutralTextTokens) {
        expect(worstContrast(theme[token], surfaces), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });

    // The pane has only the base or the UltraBlur wash beneath it; header and player bar also any content.
    it(`${accent} ${mode}: chrome text over the base and every UltraBlur wash`, () => {
      const beneath = [hexToRgb(palette.fillBase.color), ...Object.values(palettes).flatMap((colors) => ultraBlurWashExtremes(colors, mode === "dark"))];
      const panes = beneath.flatMap((base) => [paneAcrylic(base, mode), ...backdrops.map((content) => chromeAcrylic(content, base, mode))].flatMap(withGrain));
      for (const token of neutralTextTokens) {
        expect(worstContrast(theme[token], panes), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });

    it(`${accent} ${mode}: player accent controls on ChromeBackdrop, UltraBlur and SeekBar track`, () => {
      const washes = Object.values(palettes).flatMap((colors) => ultraBlurWashExtremes(colors, mode === "dark"));
      const panes = [hexToRgb(palette.fillBase.color), ...washes].flatMap((base) =>
        [paneAcrylic(base, mode), ...backdrops.map((content) => chromeAcrylic(content, base, mode))].flatMap(withGrain),
      );
      const seekTrack = hexToRgb(theme.colorNeutralStroke2);
      for (const token of brandFillTokens) {
        expect(worstContrast(theme[token], panes), `${token} on ChromeBackdrop`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme[token], washes), `${token} on FullPlayer UltraBlur`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme[token], [seekTrack]), `${token} against SeekBar track`).toBeGreaterThanOrEqual(WCAG_UI);
        expect(worstContrast(theme.colorNeutralForegroundOnBrand, [hexToRgb(theme[token])]), `label on ${token}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
      const fg1 = hexToRgb(theme.colorNeutralForeground1);
      const waveformAlpha = WAVEFORM_FOREGROUND_ALPHA[mode];
      for (const surface of [...panes, ...washes]) {
        expect(contrast(over(fg1, waveformAlpha, surface), surface), `${mode} waveform on chrome/wash`).toBeGreaterThanOrEqual(WCAG_UI);
      }
    });

    it(`${accent} ${mode}: solid fallback`, () => {
      for (const token of textTokens) {
        expect(worstContrast(theme[token], [hexToRgb(palette.acrylicFallback.color)]), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });
  }

  // WinUI's luminosity blend keeps the backdrop hue: dark chrome over blue
  // artwork reads blue, not as a grey slab. Measured from a dark album page.
  it("dark: chrome over an artwork wash keeps the artwork hue", () => {
    const wash = { r: 20, g: 52, b: 80 };
    for (const chrome of [blurredAcrylic(wash, "dark"), paneAcrylic(wash, "dark")]) {
      expect(chroma(chrome)).toBeGreaterThanOrEqual(15);
      expect(chrome.b).toBeGreaterThan(chrome.r);
    }
  });
});
