import type { UltraBlurColors } from "@/ultrablur/colors";
import { getBrandTokensFromPalette } from "@/theme/fluentThemeDesigner";

/**
 * Plexamp-inspired UltraBlur bake.
 *
 * Hue/chroma identity comes from k-means corner colours. Luminance is normalised
 * through Fluent's brand ramp (`getBrandTokensFromPalette`) so cover brightness
 * does not drive wash brightness:
 *  - dark → brand step 40 (rich, saturated)
 *  - light → a little of brand step 80 on white paper, which stays calmer than a lot of a bright tint
 *
 * Matches Fluent Mica layering: the bake is the opaque foundation; UI chrome
 * sits on top with low-opacity LayerFill-style surfaces (see Layout / cards).
 */
const BITMAP_W = 480;
const BITMAP_H = 270;
/** How fast a glow gives way to its neighbours; higher keeps the four colours apart. */
const FALLOFF = 5;
/** Centre of each glow, as a share of the width and height. Inset, so the colour peaks inside the frame. */
const GLOWS = { tl: [0.18, 0.2], tr: [0.88, 0.12], bl: [0.12, 0.88], br: [0.78, 0.86] } as const;
/** Field vs paper/void. Light stays mostly white with a soft pastel tint. */
const DARK_MIX = 0.95;
const LIGHT_MIX = 0.42;
/** Fluent BrandVariants steps — same L for every corner within a theme. */
const DARK_BRAND_STEP = 40 as const;
const LIGHT_BRAND_STEP = 80 as const;
/** Pure-ish white paper so light mode reads as white + colour, not grey wash. */
const LIGHT_PAPER = { r: 255, g: 255, b: 255 };
const DARK_VOID = { r: 6, g: 8, b: 12 };
/** Share of the light a dark wash loses in its outermost corners, as in Plexamp. The edges between them keep it. */
const DARK_CORNER_FALLOFF = 0.85;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function parseHex(hex: string): { r: number; g: number; b: number } {
  const raw = hex.replace("#", "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) {
    return { r: 64, g: 64, b: 64 };
  }
  return {
    r: parseInt(raw.slice(0, 2), 16),
    g: parseInt(raw.slice(2, 4), 16),
    b: parseInt(raw.slice(4, 6), 16),
  };
}

function srgbToLinear(u: number): number {
  const x = clamp01(u);
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

function linear01ToSrgb8(lin: number, dither = 0.5): number {
  const l = clamp01(lin);
  const c = l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  return Math.min(255, Math.floor(clamp01(c) * 255 + dither));
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Remap a k-means corner through Fluent's brand palette: keep hue, lock L to the
 * theme step so bright and dark covers land at the same wash brightness.
 */
function themeToneCorner(
  hex: string,
  isDarkMode: boolean,
): LinearRgb {
  const step = isDarkMode ? DARK_BRAND_STEP : LIGHT_BRAND_STEP;
  const key = hex.startsWith("#") ? hex : `#${hex}`;
  let remapped = key;
  try {
    const brand = getBrandTokensFromPalette(key);
    remapped = brand[step] || key;
  } catch {
    remapped = key;
  }
  return toLinear(parseHex(remapped));
}

type LinearRgb = { r: number; g: number; b: number };

function toLinear(rgb: { r: number; g: number; b: number }): LinearRgb {
  return { r: srgbToLinear(rgb.r / 255), g: srgbToLinear(rgb.g / 255), b: srgbToLinear(rgb.b / 255) };
}

function washInputs(colors: UltraBlurColors, isDarkMode: boolean) {
  return {
    tl: themeToneCorner(colors.topLeft, isDarkMode),
    tr: themeToneCorner(colors.topRight, isDarkMode),
    bl: themeToneCorner(colors.bottomLeft, isDarkMode),
    br: themeToneCorner(colors.bottomRight, isDarkMode),
    paper: toLinear(isDarkMode ? DARK_VOID : LIGHT_PAPER),
    mix: isDarkMode ? DARK_MIX : LIGHT_MIX,
    cornerFalloff: isDarkMode ? DARK_CORNER_FALLOFF : 0,
  };
}

/**
 * The extreme pixels of a bake, as 8-bit sRGB. Every pixel is a weighted mean
 * of the four washes, dimmed by at most the corner falloff, so these bound the
 * colours text can land on.
 */
export function ultraBlurWashExtremes(
  colors: UltraBlurColors,
  isDarkMode: boolean,
): Array<{ r: number; g: number; b: number }> {
  const { tl, tr, bl, br, paper, mix, cornerFalloff } = washInputs(colors, isDarkMode);
  const bounds = [{ light: 1 - cornerFalloff, dither: 0 }, { light: 1, dither: 1 }];
  return [tl, tr, bl, br].flatMap((wash) => bounds.map(({ light, dither }) => ({
    r: linear01ToSrgb8((wash.r * mix + paper.r * (1 - mix)) * light, dither),
    g: linear01ToSrgb8((wash.g * mix + paper.g * (1 - mix)) * light, dither),
    b: linear01ToSrgb8((wash.b * mix + paper.b * (1 - mix)) * light, dither),
  })));
}

const BAKE_CACHE_VERSION = "ub14";
const bakeCache = new Map<string, string>();

/**
 * Bake a soft 4-corner ultrablur wash into a static PNG data URL.
 */
export function renderUltraBlurDataUrl(colors: UltraBlurColors, isDarkMode: boolean): string | null {
  if (typeof document === "undefined") {
    return null;
  }

  const cacheKey = `${BAKE_CACHE_VERSION}:${isDarkMode ? "d" : "l"}:${colors.topLeft}:${colors.topRight}:${colors.bottomLeft}:${colors.bottomRight}`;
  const cached = bakeCache.get(cacheKey);
  if (cached) return cached;

  const { tl, tr, bl, br, paper, mix, cornerFalloff } = washInputs(colors, isDarkMode);
  const rand = mulberry32(fnv1a32(cacheKey));

  const src = document.createElement("canvas");
  src.width = BITMAP_W;
  src.height = BITMAP_H;
  const sctx = src.getContext("2d");
  if (!sctx) return null;

  const image = sctx.createImageData(BITMAP_W, BITMAP_H);
  const falloff = (size: number, centre: number) =>
    Float64Array.from({ length: size }, (_, i) => Math.exp(-FALLOFF * (i / (size - 1) - centre) ** 2));
  const glows = [
    { wash: tl, centre: GLOWS.tl },
    { wash: tr, centre: GLOWS.tr },
    { wash: bl, centre: GLOWS.bl },
    { wash: br, centre: GLOWS.br },
  ].map(({ wash, centre: [x, y] }) => ({ wash, columns: falloff(BITMAP_W, x), rows: falloff(BITMAP_H, y) }));

  for (let y = 0; y < BITMAP_H; y += 1) {
    const ny = y / (BITMAP_H - 1);
    for (let x = 0; x < BITMAP_W; x += 1) {
      const nx = x / (BITMAP_W - 1);
      let sum = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (const { wash, columns, rows } of glows) {
        const weight = columns[x] * rows[y];
        sum += weight;
        r += wash.r * weight;
        g += wash.g * weight;
        b += wash.b * weight;
      }
      const light = 1 - cornerFalloff * Math.abs((2 * nx - 1) * (2 * ny - 1));
      const i = (y * BITMAP_W + x) * 4;
      // The random rounding hides the steps between two 8-bit values.
      image.data[i] = linear01ToSrgb8(((r / sum) * mix + paper.r * (1 - mix)) * light, rand());
      image.data[i + 1] = linear01ToSrgb8(((g / sum) * mix + paper.g * (1 - mix)) * light, rand());
      image.data[i + 2] = linear01ToSrgb8(((b / sum) * mix + paper.b * (1 - mix)) * light, rand());
      image.data[i + 3] = 255;
    }
  }
  sctx.putImageData(image, 0, 0);

  try {
    const dataUrl = src.toDataURL("image/png");
    if (bakeCache.size > 48) {
      const oldest = bakeCache.keys().next().value;
      if (oldest) bakeCache.delete(oldest);
    }
    bakeCache.set(cacheKey, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}
