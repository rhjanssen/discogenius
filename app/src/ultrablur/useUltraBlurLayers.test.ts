import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { ULTRABLUR_FADE_MS, useUltraBlurLayers } from "./useUltraBlurLayers";

vi.mock("@/ultrablur/renderUltraBlurBitmap", () => ({ renderUltraBlurDataUrl: (colors: UltraBlurColors) => colors.topLeft }));

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] }); });
afterEach(() => { vi.useRealTimers(); });

const uniform = (hex: string): UltraBlurColors => ({ topLeft: hex, topRight: hex, bottomLeft: hex, bottomRight: hex, accent: hex });

it("keeps artwork that arrives while the one before it is still fading in", () => {
  const { result, rerender } = renderHook(({ hex }) => useUltraBlurLayers(uniform(hex), true), { initialProps: { hex: "#000000" } });
  rerender({ hex: "#112233" });
  act(() => { vi.advanceTimersByTime(ULTRABLUR_FADE_MS + 45); });
  rerender({ hex: "#445566" });
  act(() => { vi.advanceTimersByTime(2 * ULTRABLUR_FADE_MS); });

  expect(result.current.map(({ url, visible }) => [url, visible])).toEqual([["#445566", true]]);
});
