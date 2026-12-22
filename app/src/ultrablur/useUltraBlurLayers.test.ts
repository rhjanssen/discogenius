import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { ULTRABLUR_FADE_MS, useUltraBlurLayers } from "./useUltraBlurLayers";

vi.mock("@/ultrablur/renderUltraBlurBitmap", () => ({ renderUltraBlurDataUrl: () => "data:image/png;base64,artwork" }));

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] }); });
afterEach(() => { vi.useRealTimers(); });

it("keeps artwork that arrives while the neutral base is still fading in", () => {
  const { result, rerender } = renderHook(
    ({ colors }: { colors: UltraBlurColors | null }) => useUltraBlurLayers(colors, true),
    { initialProps: { colors: null as UltraBlurColors | null } },
  );
  act(() => { vi.advanceTimersByTime(ULTRABLUR_FADE_MS + 45); });
  rerender({ colors: { topLeft: "#112233", topRight: "#112233", bottomLeft: "#112233", bottomRight: "#112233" } as UltraBlurColors });
  act(() => { vi.advanceTimersByTime(2 * ULTRABLUR_FADE_MS); });

  expect(result.current.map((layer) => layer.visible)).toEqual([true]);
});
