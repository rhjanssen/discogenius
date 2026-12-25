import type { UltraBlurColors } from "@/ultrablur/colors";

/**
 * The colours of a picture: k-means over its chromatic pixels (skip near-white /
 * near-black / grey) in a simple Lab-ish space. The background takes four diverse
 * colours that cover some ground, each in the corner nearest to it. The accent is
 * the most telling one, which may be a detail.
 *
 * Corner-region averages fail on white-bordered art (Bastille "&") because the
 * accents live in the centre — this whole-image chromatic palette does not.
 */

type RGB01 = { r: number; g: number; b: number };
type Lab = { L: number; a: number; b: number };
type Point = { lab: Lab; rgb: RGB01; w: number; sat: number; luma: number; x: number; y: number };
type Placed = { rgb: RGB01; x: number; y: number };
type Cluster = Placed & {
  center: Lab;
  totalW: number;
  avgSat: number;
  avgLuma: number;
  pixels: number;
  /** Centre of its pixels, as a share of the width and height. */
  x: number;
  y: number;
};

const TARGET = 96;
const K = 6;
const MAX_SAMPLES = 8_000;
const MIN_CHROMA = 0.08;
const MIN_SAT = 0.12;
const NEAR_WHITE = 0.92;
const NEAR_BLACK = 0.06;
/** Share of the coloured pixels a colour needs for a corner of the background. */
const MIN_CORNER_SHARE = 0.02;
/** How much the size of a colour counts for the accent, beside how strong it is. */
const ACCENT_SIZE_EXPONENT = 0.25;

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function rgbToHex(r: number, g: number, b: number): string {
  const to2 = (n: number) => Math.min(255, Math.max(0, Math.round(n))).toString(16).padStart(2, "0");
  return `#${to2(r * 255)}${to2(g * 255)}${to2(b * 255)}`.toUpperCase();
}

function mixRgb(a: RGB01, b: RGB01, t: number): RGB01 {
  const tt = clamp01(t);
  return {
    r: a.r + (b.r - a.r) * tt,
    g: a.g + (b.g - a.g) * tt,
    b: a.b + (b.b - a.b) * tt,
  };
}

/** Compact sRGB → OKLab-ish for clustering (enough separation for palette picks). */
function rgbToLab(rgb: RGB01): Lab {
  const l = 0.4122214708 * rgb.r + 0.5363325363 * rgb.g + 0.0514459929 * rgb.b;
  const m = 0.2119034982 * rgb.r + 0.6806995451 * rgb.g + 0.1073969566 * rgb.b;
  const s = 0.0883024619 * rgb.r + 0.2817188376 * rgb.g + 0.6299787005 * rgb.b;
  const l_ = Math.cbrt(Math.max(l, 0));
  const m_ = Math.cbrt(Math.max(m, 0));
  const s_ = Math.cbrt(Math.max(s, 0));
  return {
    L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  };
}

function labDist2(a: Lab, b: Lab): number {
  const dL = a.L - b.L;
  const da = a.a - b.a;
  const db = a.b - b.b;
  return dL * dL + da * da + db * db;
}

/** Distance without lightness: the bake gives all four colours the same lightness, so a dark red and a red become one. */
function tintDist2(a: Lab, b: Lab): number {
  return (a.a - b.a) ** 2 + (a.b - b.b) ** 2;
}

function chromaSatLuma(rgb: RGB01): { chroma: number; sat: number; luma: number } {
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  const chroma = max - min;
  const luma = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
  const sat = max <= 1e-6 ? 0 : chroma / max;
  return { chroma, sat, luma };
}

function collectPoints(data: Uint8ClampedArray, width: number, height: number): Point[] {
  const points: Point[] = [];
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / MAX_SAMPLES)));

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      if (a < 16) continue;

      const rgb: RGB01 = {
        r: data[i] / 255,
        g: data[i + 1] / 255,
        b: data[i + 2] / 255,
      };
      const { chroma, sat, luma } = chromaSatLuma(rgb);

      // Only real colours — white borders / black voids / grey never enter the palette.
      if (luma >= NEAR_WHITE && chroma < 0.06) continue;
      if (luma <= NEAR_BLACK) continue;
      if (chroma < MIN_CHROMA || sat < MIN_SAT) continue;

      const satW = Math.pow(sat, 1.35);
      const lumaW = 1 - Math.min(1, Math.abs(luma - 0.55) / 0.55);
      const weight = (0.15 + 0.85 * satW * (0.4 + 0.6 * lumaW)) * (a / 255);

      points.push({ lab: rgbToLab(rgb), rgb, w: weight, sat, luma, x: x / (width - 1), y: y / (height - 1) });
      if (points.length >= MAX_SAMPLES) return points;
    }
  }

  return points;
}

function initCenters(points: Point[], k: number): Lab[] {
  const kk = Math.max(1, Math.min(k, points.length));
  const centers: Lab[] = [];
  let best = points[0];
  for (const p of points) {
    if (p.w > best.w) best = p;
  }
  centers.push(best.lab);

  while (centers.length < kk) {
    let bestPoint: Point | null = null;
    let bestScore = -1;
    for (const p of points) {
      let minD = Infinity;
      for (const c of centers) {
        const d = labDist2(p.lab, c);
        if (d < minD) minD = d;
      }
      const score = minD * p.w;
      if (score > bestScore) {
        bestScore = score;
        bestPoint = p;
      }
    }
    if (!bestPoint) break;
    centers.push(bestPoint.lab);
  }
  return centers;
}

function kmeans(points: Point[], k: number, iters: number): Cluster[] {
  const centers = initCenters(points, k);
  const kk = centers.length;

  for (let iter = 0; iter < iters; iter += 1) {
    const sumL = new Array(kk).fill(0);
    const sumA = new Array(kk).fill(0);
    const sumB = new Array(kk).fill(0);
    const sumW = new Array(kk).fill(0);

    for (const p of points) {
      let bestIdx = 0;
      let bestD = Infinity;
      for (let c = 0; c < kk; c += 1) {
        const d = labDist2(p.lab, centers[c]);
        if (d < bestD) {
          bestD = d;
          bestIdx = c;
        }
      }
      sumL[bestIdx] += p.lab.L * p.w;
      sumA[bestIdx] += p.lab.a * p.w;
      sumB[bestIdx] += p.lab.b * p.w;
      sumW[bestIdx] += p.w;
    }

    for (let c = 0; c < kk; c += 1) {
      if (sumW[c] <= 1e-6) continue;
      centers[c] = {
        L: sumL[c] / sumW[c],
        a: sumA[c] / sumW[c],
        b: sumB[c] / sumW[c],
      };
    }
  }

  const clusters: Cluster[] = centers.map((center) => ({
    center,
    rgb: { r: 0, g: 0, b: 0 },
    totalW: 0,
    avgSat: 0,
    avgLuma: 0,
    pixels: 0,
    x: 0,
    y: 0,
  }));

  for (const p of points) {
    let bestIdx = 0;
    let bestD = Infinity;
    for (let c = 0; c < kk; c += 1) {
      const d = labDist2(p.lab, centers[c]);
      if (d < bestD) {
        bestD = d;
        bestIdx = c;
      }
    }
    clusters[bestIdx].rgb.r += p.rgb.r * p.w;
    clusters[bestIdx].rgb.g += p.rgb.g * p.w;
    clusters[bestIdx].rgb.b += p.rgb.b * p.w;
    clusters[bestIdx].avgSat += p.sat * p.w;
    clusters[bestIdx].avgLuma += p.luma * p.w;
    clusters[bestIdx].x += p.x * p.w;
    clusters[bestIdx].y += p.y * p.w;
    clusters[bestIdx].totalW += p.w;
    clusters[bestIdx].pixels += 1;
  }

  return clusters
    .filter((c) => c.totalW > 1e-6)
    .map((c) => ({
      ...c,
      rgb: {
        r: c.rgb.r / c.totalW,
        g: c.rgb.g / c.totalW,
        b: c.rgb.b / c.totalW,
      },
      avgSat: c.avgSat / c.totalW,
      avgLuma: c.avgLuma / c.totalW,
      x: c.x / c.totalW,
      y: c.y / c.totalW,
    }));
}

function pickFour(clusters: Cluster[]): Placed[] {
  const total = clusters.reduce((sum, c) => sum + c.pixels, 0);
  const scored = clusters
    .filter((c) => c.pixels >= total * MIN_CORNER_SHARE)
    .map((c) => {
      const lPenalty = 1 - Math.min(1, Math.abs(c.avgLuma - 0.55) / 0.55);
      const score = c.totalW * (0.35 + 0.65 * c.avgSat) * (0.55 + 0.45 * lPenalty);
      return { ...c, score };
    })
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return [];

  const candidates = scored.slice(0, Math.min(10, scored.length));
  const chosen: typeof candidates = [candidates[0]];

  while (chosen.length < 4 && chosen.length < candidates.length) {
    let bestIdx = -1;
    let bestMinD = -1;
    for (let i = 1; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (chosen.includes(cand)) continue;
      let minD = Infinity;
      for (const ch of chosen) {
        minD = Math.min(minD, tintDist2(cand.center, ch.center));
      }
      if (minD > bestMinD) {
        bestMinD = minD;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    chosen.push(candidates[bestIdx]);
  }

  const colors: Placed[] = [...chosen];
  while (colors.length < 4 && colors.length > 0) {
    const last = colors[colors.length - 1];
    colors.push({ ...last, rgb: mixRgb(last.rgb, { r: 0, g: 0, b: 0 }, 0.18 + 0.06 * colors.length) });
  }
  return colors;
}

function pickAccent(clusters: Cluster[]): string | null {
  const strength = (c: Cluster) => Math.hypot(c.center.a, c.center.b) * c.pixels ** ACCENT_SIZE_EXPONENT;
  const best = clusters.reduce<Cluster | null>((a, b) => (a && strength(a) >= strength(b) ? a : b), null);
  return best && chromaSatLuma(best.rgb).chroma >= MIN_CHROMA ? rgbToHex01(best.rgb) : null;
}

const CORNERS = [
  { corner: "topLeft", x: 0, y: 0 },
  { corner: "topRight", x: 1, y: 0 },
  { corner: "bottomLeft", x: 0, y: 1 },
  { corner: "bottomRight", x: 1, y: 1 },
] as const;

/** Each colour goes to a corner of its own, all as near as possible to where they are in the picture. */
function arrangeToCorners(colors: Placed[]): Omit<UltraBlurColors, "accent"> {
  let best: Placed[] = colors;
  let bestDistance = Infinity;
  const place = (placed: Placed[], left: Placed[], distance: number) => {
    if (distance >= bestDistance) return;
    if (left.length === 0) {
      best = placed;
      bestDistance = distance;
      return;
    }
    const corner = CORNERS[placed.length];
    left.forEach((color, index) => place(
      [...placed, color],
      left.filter((_, other) => other !== index),
      distance + (color.x - corner.x) ** 2 + (color.y - corner.y) ** 2,
    ));
  };
  place([], colors, 0);
  return Object.fromEntries(CORNERS.map(({ corner }, index) => [corner, rgbToHex01(best[index].rgb)])) as unknown as Omit<UltraBlurColors, "accent">;
}

function rgbToHex01(c: RGB01): string {
  return rgbToHex(c.r, c.g, c.b);
}

/**
 * Prefer the painted hero URL so UltraBlur shares the browser cache with the
 * visible <img>. Remapping to cover-250 used to force a second media-cover
 * request that could await slow on-the-fly resolveAlbumArtwork (~seconds)
 * even after the hero was already on screen.
 */
export function ultrablurSourceUrl(imageUrl: string): string {
  return String(imageUrl || "").trim();
}

export function extractUltraBlurColorsFromImage(image: HTMLImageElement): UltraBlurColors | null {
  if (!image.naturalWidth || !image.naturalHeight) {
    return null;
  }

  const scale = Math.min(1, TARGET / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(8, Math.round(image.naturalWidth * scale));
  const height = Math.max(8, Math.round(image.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(image, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    const points = collectPoints(data, width, height);

    const clusters = points.length >= 24 ? kmeans(points, K, 12) : [];
    let picked = pickFour(clusters);

    if (picked.length < 4) {
      let r = 0;
      let g = 0;
      let b = 0;
      let w = 0;
      for (const p of points) {
        r += p.rgb.r * p.w;
        g += p.rgb.g * p.w;
        b += p.rgb.b * p.w;
        w += p.w;
      }
      const fallback: RGB01 = w > 0
        ? { r: r / w, g: g / w, b: b / w }
        : { r: 0.22, g: 0.22, b: 0.22 };
      picked = [
        mixRgb(fallback, { r: 0, g: 0, b: 0 }, 0.12),
        fallback,
        mixRgb(fallback, { r: 1, g: 1, b: 1 }, 0.06),
        mixRgb(fallback, { r: 0, g: 0, b: 0 }, 0.22),
      ].map((rgb) => ({ rgb, x: 0.5, y: 0.5 }));
    }

    return { ...arrangeToCorners(picked), accent: pickAccent(clusters) };
  } catch {
    return null;
  }
}
