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

/** A square cover of equal horizontal bands. */
function coverOf(bands: Array<[number, number, number]>): HTMLImageElement {
  const size = 90;
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    const band = bands[Math.floor((Math.floor(i / size) * bands.length) / size)];
    data.set([...band, 255], i * 4);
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
    const colors = extractUltraBlurColorsFromImage(coverOf([
      [220, 60, 50], [70, 12, 8], [225, 175, 40], [60, 90, 200], [18, 28, 70], [50, 160, 80],
    ]));
    const hues = Object.values(colors!).map(hue).sort((a, b) => a - b);
    const gaps = hues.map((value, index) => ((hues[(index + 1) % 4] - value) + 360) % 360);
    expect(Math.min(...gaps)).toBeGreaterThan(20);
  });
});
