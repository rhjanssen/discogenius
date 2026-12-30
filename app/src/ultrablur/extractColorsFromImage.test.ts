import { afterEach, describe, expect, it, vi } from "vitest";
import { extractUltraBlurColorsFromImage } from "@/ultrablur/extractColorsFromImage";
import { hexToRgb } from "@/ultrablur/color";

function hue(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  const sector = max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
  return (sector * 60 + 360) % 360;
}

type Rgb = [number, number, number];
const size = 90;

function coverOf(colorAt: (x: number, y: number) => Rgb): HTMLImageElement {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    data.set([...colorAt(i % size, Math.floor(i / size)), 255], i * 4);
  }
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: () => undefined,
    getImageData: () => ({ data }),
  } as unknown as CanvasRenderingContext2D);
  return { naturalWidth: size, naturalHeight: size } as HTMLImageElement;
}

describe("UltraBlur colours of a cover", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("spends the four corners on different hues, not on light and dark versions of one", () => {
    const bands: Rgb[] = [[220, 60, 50], [70, 12, 8], [225, 175, 40], [60, 90, 200], [18, 28, 70], [50, 160, 80]];
    const { accent: _accent, ...corners } = extractUltraBlurColorsFromImage(coverOf((_x, y) => bands[Math.floor((y * bands.length) / size)]))!;
    const hues = Object.values(corners).map(hue).sort((a, b) => a - b);
    const gaps = hues.map((value, index) => ((hues[(index + 1) % 4] - value) + 360) % 360);
    expect(Math.min(...gaps)).toBeGreaterThan(20);
  });

  it("gives a colour that fills most of the cover more of the background than a small one", () => {
    const colors = extractUltraBlurColorsFromImage(coverOf((x, y) => (
      x < 27 && y > 63 ? [200, 60, 30] : x < 27 && y < 27 ? [150, 20, 30] : [30, 170, 150]
    )))!;
    expect(hue(colors.topRight)).toBeCloseTo(171, -1);
    expect(hue(colors.bottomRight)).toBeCloseTo(171, -1);
    expect(hue(colors.bottomLeft)).toBeCloseTo(11, -1);
  });

  it("puts a colour in the corner where the cover has it", () => {
    const colors = extractUltraBlurColorsFromImage(coverOf((x, y) => (
      y < size / 2 ? (x < size / 2 ? [200, 40, 40] : [40, 160, 60]) : (x < size / 2 ? [40, 80, 200] : [210, 170, 40])
    )))!;
    expect(hue(colors.topLeft)).toBeCloseTo(0, -1);
    expect(hue(colors.topRight)).toBeCloseTo(130, -1);
    expect(hue(colors.bottomLeft)).toBeCloseTo(225, -1);
    expect(hue(colors.bottomRight)).toBeCloseTo(46, -1);
  });

  it("keeps a grey cover grey and without an accent", () => {
    const { accent, ...corners } = extractUltraBlurColorsFromImage(coverOf((x) => [60 + x, 60 + x, 60 + x]))!;
    expect(accent).toBeNull();
    for (const { r, g, b } of Object.values(corners).map(hexToRgb)) {
      expect([g, b]).toEqual([r, r]);
    }
  });

  it("takes the accent of a muted cover from a small vivid detail, but no corner of the background", () => {
    const { accent, ...corners } = extractUltraBlurColorsFromImage(coverOf((x, y) => (
      x < 11 && y < 11 ? [190, 25, 20] : y < size / 2 ? [80, 104, 128] : [120, 146, 170]
    )))!;
    expect(hue(accent!)).toBeCloseTo(2, -1);
    for (const corner of Object.values(corners)) {
      expect(hue(corner)).toBeCloseTo(210, -1.5);
    }
  });
});
