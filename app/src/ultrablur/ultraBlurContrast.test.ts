import { describe, expect, it } from "vitest";
import { darkTheme, lightTheme } from "@/theme/theme";
import { acrylicOpacity, acrylicTokens } from "@/theme/materials";
import { hexToRgb, type RGB } from "@/ultrablur/color";
import type { UltraBlurColors } from "@/ultrablur/colors";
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
// yellow (the brightest hue), plus mixed corners. There is no default palette.
const palettes: Record<string, UltraBlurColors> = {
  white: uniform("#ffffff"),
  black: uniform("#000000"),
  yellow: uniform("#ffff00"),
  red: uniform("#ff0000"),
  blue: uniform("#0000ff"),
  mixed: { topLeft: "#ffffff", topRight: "#000000", bottomLeft: "#ffff00", bottomRight: "#00ffff" },
};

const themes = [
  { mode: "light" as const, theme: lightTheme },
  { mode: "dark" as const, theme: darkTheme },
];

function worstContrast(textHex: string, backgrounds: RGB[]): number {
  const text = hexToRgb(textHex);
  return Math.min(...backgrounds.map((background) => contrast(text, background)));
}

const textTokens = [
  "colorNeutralForeground1",
  "colorNeutralForeground2",
  "colorNeutralForeground3",
  "colorBrandForeground1",
] as const;

describe("text contrast on the neutral base and solid content layer", () => {
  for (const { mode, theme } of themes) {
    it(`${mode}: base (Background3) and cards (Background1)`, () => {
      for (const surface of [theme.colorNeutralBackground3, theme.colorNeutralBackground1]) {
        for (const token of textTokens) {
          expect(worstContrast(theme[token], [hexToRgb(surface)]), `${token} on ${surface}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      }
    });
  }
});

describe("text contrast over the worst-case UltraBlur", () => {
  for (const { mode, theme } of themes) {
    for (const [name, colors] of Object.entries(palettes)) {
      const washes = ultraBlurWashExtremes(colors, mode === "dark");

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

describe("text contrast on Acrylic over any backdrop", () => {
  // Acrylic blurs whatever is beneath it: posters, the UltraBlur wash, or the
  // neutral base. Bound it by flat extremes; a blur only averages them.
  const backdrops = ["#000000", "#ffffff", "#ffff00", "#ff0000", "#0000ff", "#00ffff"].map(hexToRgb);
  // The grain is black-to-white turbulence at `noiseOpacity`.
  const grain = [{ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }];

  for (const { mode, theme } of themes) {
    it(`${mode}: menu and flyout text`, () => {
      const { luminosity, tint } = acrylicOpacity[mode];
      const surfaces = backdrops.flatMap((backdrop) => {
        const lit = over(hexToRgb(theme.colorNeutralBackground1), luminosity, backdrop);
        const tinted = over(hexToRgb(theme.colorNeutralBackground3), tint, lit);
        return [tinted, ...grain.map((g) => over(g, acrylicTokens.noiseOpacity, tinted))];
      });
      for (const token of textTokens) {
        expect(worstContrast(theme[token], surfaces), token).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });
  }
});
