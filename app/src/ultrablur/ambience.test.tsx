import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UltraBlurColors } from "@/ultrablur/colors";

const setting = vi.hoisted(() => ({ artworkColors: "both", accent: null as string | null }));

vi.mock("@/ultrablur/renderUltraBlurBitmap", () => ({
  renderUltraBlurDataUrl: (colors: UltraBlurColors) => `data:image/png;bake=${colors.topLeft}`,
}));

vi.mock("@/providers/themeContext", () => {
  const setBrandKeyColor = (color: string | null) => { setting.accent = color; };
  return { useTheme: () => ({ isDarkMode: false, artworkColors: setting.artworkColors, setBrandKeyColor }) };
});

import { UltraBlurProvider } from "@/providers/UltraBlurProvider";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { useArtworkAmbience } from "@/hooks/useArtworkAmbience";
import { seedUltraBlurColorCache } from "@/ultrablur/useUltraBlur";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";
import { ULTRABLUR_FADE_MS } from "@/ultrablur/useUltraBlurLayers";

const uniform = (hex: string): UltraBlurColors => ({ topLeft: hex, topRight: hex, bottomLeft: hex, bottomRight: hex, accent: hex });
const artistCover = "/media-cover/Artists/1/poster.jpg";
const albumCover = "/media-cover/Albums/2/cover.jpg";
const artistBake = "data:image/png;bake=#112233";
const albumBake = "data:image/png;bake=#445566";

function Shell() {
  play = useUltraBlurContext().setPlayingArtwork;
  return <UltraBlurBackground />;
}

function ArtworkPage({ cover }: { cover: string | null | undefined }) {
  useArtworkAmbience(cover);
  return null;
}

let play: (cover?: string) => void;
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
    setting.artworkColors = "both";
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

  it("takes no colours at all when that is switched off", () => {
    setting.artworkColors = "off";
    renderApp("/artist");
    act(() => play(albumCover));
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([]);
  });

  it("lets what is playing colour other pages, and a page with artwork keep its own", () => {
    renderApp("/library");
    expect(layers()).toEqual([]);
    act(() => play(albumCover));
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([[albumBake, "1"]]);
    expect(setting.accent).toBe("#445566");

    go("/artist");
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([[artistBake, "1"]]);
    expect(setting.accent).toBe("#112233");

    go("/library");
    expect(setting.accent).toBe("#445566");
    act(() => play(undefined));
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([]);
    expect(setting.accent).toBeNull();
  });

  it("takes the colours of the page only, or of what is playing only", () => {
    setting.artworkColors = "page";
    renderApp("/library");
    act(() => play(albumCover));
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([]);
    cleanup();

    setting.artworkColors = "playing";
    renderApp("/artist");
    act(() => play(albumCover));
    advance(ULTRABLUR_FADE_MS + 100);
    expect(layers()).toEqual([[albumBake, "1"]]);
  });

  it("crossfades from one palette to the next without anything in between", () => {
    renderApp("/artist");
    expect(layers()).toEqual([[artistBake, "0"]]);
    advance(ULTRABLUR_FADE_MS + 100);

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

  it("holds the previous artwork while the next artwork page loads, but never reuses it after a page without", () => {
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

  it("goes to the plain base when an artwork page has no artwork", () => {
    renderApp("/artist");
    advance(ULTRABLUR_FADE_MS + 100);

    go("/album-no-cover");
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
