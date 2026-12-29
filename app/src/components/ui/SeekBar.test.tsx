import { FluentProvider, webDarkTheme, webLightTheme } from "@fluentui/react-components";
import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ThemeProviderContext, type ThemeProviderState } from "@/providers/themeContext";
import { SeekBar, WAVEFORM_FOREGROUND_ALPHA } from "./SeekBar";

const insertedRules: string[] = [];

beforeAll(() => {
  const originalInsertRule = CSSStyleSheet.prototype.insertRule;
  vi.spyOn(CSSStyleSheet.prototype, "insertRule").mockImplementation(function (
    this: CSSStyleSheet,
    rule: string,
    index?: number,
  ) {
    insertedRules.push(rule);
    return originalInsertRule.call(this, rule, index);
  });
});

afterEach(cleanup);
afterAll(() => {
  vi.restoreAllMocks();
});

function makeThemeState(isDarkMode: boolean): ThemeProviderState {
  return {
    theme: isDarkMode ? "dark" : "light",
    setTheme: vi.fn(),
    isDarkMode,
    accentColor: "orange",
    setAccentColor: vi.fn(),
    artworkColors: "both",
    setArtworkColors: vi.fn(),
    seekBarShape: "bars",
    setSeekBarShape: vi.fn(),
    brandKeyColor: null,
    setBrandKeyColor: vi.fn(),
  };
}

const playback = {
  currentTime: 30,
  duration: 120,
  seek: vi.fn(),
  scrub: vi.fn(),
};

const waveform = {
  levels: [0.2, 0.5, 0.8, 0.4, 0.9],
  shape: "bars" as const,
};

function readTrackBackgroundRules(track: HTMLElement): { base: string[]; forcedColors: string[] } {
  const classes = new Set(Array.from(track.classList));
  const base: string[] = [];
  const forcedColors: string[] = [];
  const matchesClass = (selectorText: string) =>
    selectorText.split(",").some((part) => {
      const match = part.trim().match(/^\.([a-zA-Z0-9_-]+)$/);
      return match !== null && classes.has(match[1]);
    });

  for (const rule of insertedRules) {
    const mediaMatch = rule.match(/^@media\s*\(forced-colors:\s*active\)\s*\{([^{}]+)\{([^{}]+)\}\}$/i);
    if (mediaMatch) {
      if (matchesClass(mediaMatch[1])) {
        const bg = mediaMatch[2].match(/background-color:\s*([^;]+)/i);
        if (bg) forcedColors.push(bg[1].trim());
      }
      continue;
    }
    const plainMatch = rule.match(/^([^{}]+)\{([^{}]+)\}$/);
    if (plainMatch && matchesClass(plainMatch[1])) {
      const bg = plainMatch[2].match(/background-color:\s*([^;]+)/i);
      if (bg) base.push(bg[1].trim());
    }
  }
  return { base, forcedColors };
}

function renderTrackRules(options: { isDarkMode?: boolean; withWaveform?: boolean }) {
  const { isDarkMode, withWaveform = true } = options;
  const bar = (
    <SeekBar
      playback={playback}
      source="/track.flac"
      waveform={withWaveform ? waveform : undefined}
    />
  );
  const tree = isDarkMode === undefined ? bar : (
    <FluentProvider theme={isDarkMode ? webDarkTheme : webLightTheme}>
      <ThemeProviderContext.Provider value={makeThemeState(isDarkMode)}>
        {bar}
      </ThemeProviderContext.Provider>
    </FluentProvider>
  );
  const { unmount } = render(tree);
  const track = screen.getByTestId("audio-player-scrubber").firstElementChild as HTMLElement;
  const rules = readTrackBackgroundRules(track);
  unmount();
  return rules;
}

describe("SeekBar waveform contrast styling", () => {
  it("uses higher foreground tint in light mode while preserving dark mode", () => {
    const light = renderTrackRules({ isDarkMode: false });
    const dark = renderTrackRules({ isDarkMode: true });

    expect(light.base).toHaveLength(1);
    expect(dark.base).toHaveLength(1);
    expect(light.base[0]).toContain(`${WAVEFORM_FOREGROUND_ALPHA.light * 100}%`);
    expect(dark.base[0]).toContain(`${WAVEFORM_FOREGROUND_ALPHA.dark * 100}%`);
    expect(light.base[0]).not.toBe(dark.base[0]);
    expect(light.forcedColors).toContain("GrayText");
    expect(dark.forcedColors).toContain("GrayText");
    expect(WAVEFORM_FOREGROUND_ALPHA.light).toBeGreaterThan(WAVEFORM_FOREGROUND_ALPHA.dark);
  });

  it("defaults to light-mode waveform contrast when no ThemeProviderContext is mounted", () => {
    const withoutProvider = renderTrackRules({});
    const light = renderTrackRules({ isDarkMode: false });

    expect(withoutProvider.base).toEqual(light.base);
  });

  it("keeps plain-track styling unchanged when no waveform is supplied", () => {
    const lightPlain = renderTrackRules({ isDarkMode: false, withWaveform: false });
    const darkPlain = renderTrackRules({ isDarkMode: true, withWaveform: false });

    expect(lightPlain.base.join(" ")).not.toContain("color-mix");
    expect(darkPlain.base.join(" ")).not.toContain("color-mix");
  });
});
