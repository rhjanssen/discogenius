import { describe, expect, it } from "vitest";
import { darkTheme, layerFillAlpha, lightTheme } from "@/theme/theme";
import { hexToRgb, type RGB } from "@/ultrablur/color";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { getThemeDefaultColors } from "@/ultrablur/colors";
import { ultraBlurWashExtremes } from "@/ultrablur/renderUltraBlurBitmap";

const WCAG_AA_TEXT = 4.5;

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

const uniform = (hex: string): UltraBlurColors => ({ topLeft: hex, topRight: hex, bottomLeft: hex, bottomRight: hex });

// Extreme artwork: blown-out white, crushed black, saturated primaries and
// yellow (the brightest hue), plus mixed corners and the no-artwork default.
const palettes: Record<string, UltraBlurColors> = {
  white: uniform("#ffffff"),
  black: uniform("#000000"),
  yellow: uniform("#ffff00"),
  red: uniform("#ff0000"),
  blue: uniform("#0000ff"),
  mixed: { topLeft: "#ffffff", topRight: "#000000", bottomLeft: "#ffff00", bottomRight: "#00ffff" },
  defaultLight: getThemeDefaultColors(false),
  defaultDark: getThemeDefaultColors(true),
};

const themes = [
  { mode: "light" as const, theme: lightTheme },
  { mode: "dark" as const, theme: darkTheme },
];

function worstContrast(textHex: string, backgrounds: RGB[]): number {
  const text = hexToRgb(textHex);
  return Math.min(...backgrounds.map((background) => contrast(text, background)));
}

describe("text contrast over the worst-case UltraBlur", () => {
  for (const { mode, theme } of themes) {
    for (const [name, colors] of Object.entries(palettes)) {
      const washes = ultraBlurWashExtremes(colors, mode === "dark");
      const layer = washes.map((wash) => over(hexToRgb(theme.colorNeutralBackground1), layerFillAlpha[mode], wash));

      it(`${mode} / ${name}: neutral and brand text on the layer surface`, () => {
        for (const token of [
          "colorNeutralForeground1",
          "colorNeutralForeground2",
          "colorNeutralForeground3",
          "colorBrandForeground1",
        ] as const) {
          expect(worstContrast(theme[token], layer), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      });

      // Header, nav pane and hero text sit on the bitmap with no layer (the
      // header scrim fades to 0 %), so they must pass on the raw wash.
      it(`${mode} / ${name}: body and secondary text directly on UltraBlur`, () => {
        for (const token of ["colorNeutralForeground1", "colorNeutralForeground2"] as const) {
          expect(worstContrast(theme[token], washes), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      });
    }
  }
});
