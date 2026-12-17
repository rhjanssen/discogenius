import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UltraBlurColors } from "@/ultrablur/colors";

vi.mock("@/ultrablur/renderUltraBlurBitmap", () => ({
  renderUltraBlurDataUrl: (colors: UltraBlurColors) => `data:image/png;bake=${colors.topLeft}`,
}));

vi.mock("@/providers/themeContext", () => {
  const setBrandKeyColor = () => undefined;
  return { useTheme: () => ({ isDarkMode: false, setBrandKeyColor }) };
});

import { UltraBlurProvider } from "@/providers/UltraBlurProvider";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { useArtworkBrandColor } from "@/hooks/useArtworkBrandColor";
import { seedUltraBlurColorCache } from "@/ultrablur/useUltraBlur";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";
import { ULTRABLUR_FADE_MS, useUltraBlurLayers } from "@/ultrablur/useUltraBlurLayers";

const uniform = (hex: string): UltraBlurColors => ({ topLeft: hex, topRight: hex, bottomLeft: hex, bottomRight: hex });
const artistCover = "/media-cover/Artists/1/poster.jpg";
const albumCover = "/media-cover/Albums/2/cover.jpg";
const artistBake = "data:image/png;bake=#112233";
const albumBake = "data:image/png;bake=#445566";

function Shell() {
  const { colors } = useUltraBlurContext();
  return <UltraBlurBackground layers={useUltraBlurLayers(colors, false)} />;
}

function ArtworkPage({ cover }: { cover: string | null | undefined }) {
  useArtworkBrandColor({ artworkUrl: cover, deriveBrandFromArtwork: true });
  return null;
}

let navigate: NavigateFunction;
function NavigateHandle() {
  navigate = useNavigate();
  return null;
}

function renderApp(initial = "/library") {
  render(
    <UltraBlurProvider>
      <MemoryRouter initialEntries={[initial]}>
        <NavigateHandle />
        <Shell />
        <Routes>
          <Route path="/library" element={<p>Library</p>} />
          <Route path="/settings" element={<p>Settings</p>} />
          <Route path="/artist" element={<ArtworkPage cover={artistCover} />} />
          <Route path="/album" element={<ArtworkPage cover={albumCover} />} />
          <Route path="/album-loading" element={<ArtworkPage cover={undefined} />} />
          <Route path="/album-no-cover" element={<ArtworkPage cover={null} />} />
        </Routes>
      </MemoryRouter>
    </UltraBlurProvider>,
  );
}

/** Every UltraBlur layer as [bitmap, opacity], bottom to top. */
function layers(): Array<[string, string]> {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-ultrablur-layer]")).map((el) => [
    el.style.backgroundImage.match(/^url\("([^"]*)"\)/)?.[1] ?? "",
    el.style.opacity,
  ]);
}

function go(path: string) {
  act(() => navigate(path));
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function mockReducedMotion(reduce: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

describe("UltraBlur ambience", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    mockReducedMotion(false);
    seedUltraBlurColorCache(artistCover, uniform("#112233"));
    seedUltraBlurColorCache(albumCover, uniform("#445566"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows only the neutral base on a neutral page", () => {
    renderApp("/library");
    advance(1000);
    expect(document.querySelector("[data-testid='app-base-layer']")).toBeTruthy();
    expect(layers()).toEqual([]);
  });

  it("fades artwork in from neutral, crossfades between artwork pages and fades out to neutral", () => {
    renderApp("/library");

    go("/artist");
    expect(layers()).toEqual([[artistBake, "0"]]);
    advance(40);
    expect(layers()).toEqual([[artistBake, "1"]]);
    advance(ULTRABLUR_FADE_MS + 100);

    // Artist → album: the artist bake stays fully opaque under the incoming
    // album bake. No neutral dip, and no other palette at any step.
    go("/album");
    expect(layers()).toEqual([[artistBake, "1"], [albumBake, "0"]]);
    advance(40);
    expect(layers()).toEqual([[artistBake, "1"], [albumBake, "1"]]);
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([[albumBake, "1"]]);

    go("/settings");
    expect(layers()).toEqual([[albumBake, "0"]]);
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([]);
  });

  it("holds the previous artwork while the next artwork page loads, but never reuses it after a neutral page", () => {
    renderApp("/artist");
    advance(ULTRABLUR_FADE_MS + 100);

    go("/album-loading");
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([[artistBake, "1"]]);

    go("/library");
    advance(ULTRABLUR_FADE_MS + 100);
    go("/album-loading");
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([]);
  });

  it("fades to neutral when an artwork page has no artwork", () => {
    renderApp("/artist");
    advance(ULTRABLUR_FADE_MS + 100);

    go("/album-no-cover");
    expect(layers()).toEqual([[artistBake, "0"]]);
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([]);
  });

  it("swaps instantly under prefers-reduced-motion", () => {
    mockReducedMotion(true);
    renderApp("/library");

    go("/artist");
    expect(layers()).toEqual([[artistBake, "1"]]);
    go("/album");
    expect(layers()).toEqual([[albumBake, "1"]]);
    go("/library");
    expect(layers()).toEqual([]);
  });
});
