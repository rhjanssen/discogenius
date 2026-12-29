import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { FluentThemeProvider } from "@/providers/FluentThemeProvider";
import { api } from "@/services/api";
import type { TrackListItem } from "@/types/track-list";
import { PlayerBar, type PlayerBarProps } from "./PlayerBar";

vi.mock("@/providers/UltraBlurContext", () => ({
  useUltraBlurContext: () => ({ layers: [], setPlayingArtwork: () => undefined }),
}));

const sampleTrack: TrackListItem = {
  id: "track-1",
  title: "Pompeii",
  artist_name: "Bastille",
  album_title: "Bad Blood",
  duration: 214,
  is_downloaded: true,
  files: [{ id: 1, file_type: "track" }] as TrackListItem["files"],
};

const upNextTrack: TrackListItem = {
  id: "track-2",
  title: "Things We Lost in the Fire",
  artist_name: "Bastille",
  album_title: "Bad Blood",
  duration: 241,
  is_downloaded: true,
  files: [{ id: 2, file_type: "track" }] as TrackListItem["files"],
};

function setViewport(width: number, height: number) {
  vi.stubGlobal("matchMedia", (query: string) => {
    const holds = [...query.matchAll(/\((min|max)-(width|height): (\d+)px\)/g)].every(([, bound, side, value]) => {
      const size = side === "width" ? width : height;
      return bound === "min" ? size >= Number(value) : size <= Number(value);
    });
    const matches = query.startsWith("not all and ") ? !holds : holds && /(min|max)-/.test(query);
    return { matches, addEventListener: () => undefined, removeEventListener: () => undefined };
  });
}

function renderPlayerBar(overrides: Partial<PlayerBarProps> = {}, extra?: React.ReactNode) {
  const props: PlayerBarProps = {
    track: sampleTrack,
    src: "/api/mediaFile/stream/1",
    file: { id: 1 },
    upNext: [upNextTrack],
    onPlay: vi.fn(),
    onPrevious: vi.fn(),
    onNext: vi.fn(),
    onEnded: vi.fn(),
    onPlaybackError: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <FluentThemeProvider>
          {extra}
          <PlayerBar {...props} />
        </FluentThemeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...result, props };
}

describe("PlayerBar volume control and keyboard shortcuts", () => {
  let playSpy: MockInstance<[], Promise<void>>;
  let pauseSpy: MockInstance<[], void>;

  beforeEach(() => {
    setViewport(1280, 900);
    localStorage.clear();
    playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, "paused", { configurable: true, value: false });
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, "paused", { configurable: true, value: true });
      this.dispatchEvent(new Event("pause"));
    });
    vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue();
    vi.spyOn(api, "getFileWaveform").mockResolvedValue({ levels: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders mute toggle and volume slider on desktop, mutes to 0, and restores prior volume on unmute", () => {
    localStorage.setItem("discogenius-volume", "0.7");
    const { container } = renderPlayerBar();
    const player = screen.getByRole("region", { name: "Player" });
    const audio = container.querySelector("audio")!;

    const muteButton = within(player).getByRole("button", { name: "Mute" });
    const volumeSlider = within(player).getByRole("slider", { name: "Volume" }) as HTMLInputElement;

    expect(muteButton).toHaveAttribute("aria-pressed", "false");
    expect(volumeSlider.value).toBe("70");
    expect(audio.volume).toBeCloseTo(0.7, 5);
    expect(audio.muted).toBe(false);

    fireEvent.click(muteButton);

    expect(within(player).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "true");
    expect(within(player).queryByRole("button", { name: "Unmute" })).toBeNull();
    expect(volumeSlider.value).toBe("0");
    expect(audio.volume).toBe(0);
    expect(audio.muted).toBe(true);

    fireEvent.click(within(player).getByRole("button", { name: "Mute" }));

    expect(within(player).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "false");
    expect(volumeSlider.value).toBe("70");
    expect(audio.volume).toBeCloseTo(0.7, 5);
    expect(audio.muted).toBe(false);

    // Dragging the slider to 30 updates volume, dragging to 0 mutes, and unmuting restores 30
    fireEvent.change(volumeSlider, { target: { value: "30" } });
    expect(audio.volume).toBeCloseTo(0.3, 5);
    expect(audio.muted).toBe(false);

    fireEvent.change(volumeSlider, { target: { value: "0" } });
    expect(audio.volume).toBe(0);
    expect(audio.muted).toBe(true);
    expect(within(player).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(within(player).getByRole("button", { name: "Mute" }));
    expect(audio.volume).toBeCloseTo(0.3, 5);
    expect(audio.muted).toBe(false);
    expect(within(player).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "false");
    expect(volumeSlider.value).toBe("30");
  });

  it("shows dynamic Mute/Unmute tooltip while keeping static aria-label=\"Mute\" and toggling aria-pressed", async () => {
    localStorage.setItem("discogenius-volume", "0.7");
    renderPlayerBar();
    const player = screen.getByRole("region", { name: "Player" });
    const muteButton = within(player).getByRole("button", { name: "Mute" });

    expect(muteButton).toHaveAttribute("aria-label", "Mute");
    expect(muteButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.focus(muteButton);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Mute");

    fireEvent.click(muteButton);
    expect(muteButton).toHaveAttribute("aria-label", "Mute");
    expect(muteButton).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Unmute");
  });

  it("removes global keyboard listeners when PlayerBar unmounts", () => {
    const { props, unmount } = renderPlayerBar();

    unmount();
    // Clear the unmount cleanup audio.pause() call before firing post-unmount keys.
    playSpy.mockClear();
    pauseSpy.mockClear();

    fireEvent.keyDown(document.body, { key: " ", code: "Space" });
    fireEvent.keyDown(document.body, { key: "N", shiftKey: true });
    fireEvent.keyDown(document.body, { key: "P", shiftKey: true });

    expect(playSpy).not.toHaveBeenCalled();
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(props.onNext).not.toHaveBeenCalled();
    expect(props.onPrevious).not.toHaveBeenCalled();
  });

  it("persists muted state alongside last non-zero volume across remounts", () => {
    localStorage.setItem("discogenius-volume", "0.45");
    const first = renderPlayerBar();
    const firstPlayer = screen.getByRole("region", { name: "Player" });

    fireEvent.click(within(firstPlayer).getByRole("button", { name: "Mute" }));
    expect(within(firstPlayer).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "true");
    first.unmount();

    const second = renderPlayerBar();
    const secondPlayer = screen.getByRole("region", { name: "Player" });
    const slider = within(secondPlayer).getByRole("slider", { name: "Volume" }) as HTMLInputElement;
    const audio = second.container.querySelector("audio")!;

    expect(slider.value).toBe("0");
    expect(audio.volume).toBe(0);
    expect(audio.muted).toBe(true);
    expect(within(secondPlayer).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(within(secondPlayer).getByRole("button", { name: "Mute" }));
    expect(slider.value).toBe("45");
    expect(audio.volume).toBeCloseTo(0.45, 5);
    expect(audio.muted).toBe(false);
    expect(within(secondPlayer).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "false");
  });

  it("controls playback via Space, M, ArrowLeft/ArrowRight, Shift+N, and Shift+P when focus is on body", () => {
    localStorage.setItem("discogenius-volume", "0.6");
    const { container, props } = renderPlayerBar();
    const audio = container.querySelector("audio")!;
    const player = screen.getByRole("region", { name: "Player" });

    // Initial autoPlay starts playing; clear call counts for clean assertions.
    playSpy.mockClear();
    pauseSpy.mockClear();

    // Space pauses then resumes
    fireEvent.keyDown(document.body, { key: " ", code: "Space" });
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document.body, { key: " ", code: "Space" });
    expect(playSpy).toHaveBeenCalledTimes(1);

    // m / M toggles mute and restores prior volume
    fireEvent.keyDown(document.body, { key: "m" });
    expect(audio.volume).toBe(0);
    expect(within(player).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.keyDown(document.body, { key: "M", shiftKey: true });
    expect(audio.volume).toBeCloseTo(0.6, 5);
    expect(within(player).getByRole("button", { name: "Mute" })).toHaveAttribute("aria-pressed", "false");

    // ArrowRight / ArrowLeft seek +/- 5s
    audio.currentTime = 30;
    fireEvent.timeUpdate(audio);

    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(audio.currentTime).toBe(35);

    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    expect(audio.currentTime).toBe(30);

    // Shift+N calls onNext
    fireEvent.keyDown(document.body, { key: "N", shiftKey: true });
    expect(props.onNext).toHaveBeenCalledTimes(1);

    // Shift+P restarts when past 3s, and calls onPrevious when within first 3s
    fireEvent.keyDown(document.body, { key: "P", shiftKey: true });
    expect(audio.currentTime).toBe(0);
    expect(props.onPrevious).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "P", shiftKey: true });
    expect(props.onPrevious).toHaveBeenCalledTimes(1);
  });

  it("ignores keyboard shortcuts when focus or target is an editable field, interactive control, or modifier combo", () => {
    localStorage.setItem("discogenius-volume", "0.8");
    const { container, props } = renderPlayerBar(
      {},
      <div>
        <input aria-label="Search input" />
        <textarea aria-label="Notes" />
        <select aria-label="Filter">
          <option value="all">All</option>
        </select>
        <div role="textbox" contentEditable suppressContentEditableWarning aria-label="Editable box" />
        <button type="button">Action button</button>
        <a href="#album">Album link</a>
        <div role="menuitem" tabIndex={0}>Menu action</div>
      </div>,
    );
    const audio = container.querySelector("audio")!;
    audio.currentTime = 20;
    fireEvent.timeUpdate(audio);
    playSpy.mockClear();
    pauseSpy.mockClear();

    const input = screen.getByRole("textbox", { name: "Search input" });
    input.focus();
    fireEvent.keyDown(input, { key: " ", code: "Space" });
    fireEvent.keyDown(input, { key: "m" });
    fireEvent.keyDown(input, { key: "ArrowRight" });
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    fireEvent.keyDown(input, { key: "N", shiftKey: true });
    fireEvent.keyDown(input, { key: "P", shiftKey: true });

    const textarea = screen.getByRole("textbox", { name: "Notes" });
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "m" });

    const select = screen.getByRole("combobox", { name: "Filter" });
    select.focus();
    fireEvent.keyDown(select, { key: " ", code: "Space" });

    const editable = screen.getByRole("textbox", { name: "Editable box" });
    editable.focus();
    fireEvent.keyDown(editable, { key: "m" });

    const actionButton = screen.getByRole("button", { name: "Action button" });
    actionButton.focus();
    fireEvent.keyDown(actionButton, { key: " ", code: "Space" });
    fireEvent.keyDown(actionButton, { key: "m" });

    const link = screen.getByRole("link", { name: "Album link" });
    link.focus();
    fireEvent.keyDown(link, { key: " ", code: "Space" });

    const menuItem = screen.getByRole("menuitem", { name: "Menu action" });
    menuItem.focus();
    fireEvent.keyDown(menuItem, { key: "m" });

    const volumeSlider = screen.getByRole("slider", { name: "Volume" });
    volumeSlider.focus();
    fireEvent.keyDown(volumeSlider, { key: "ArrowLeft" });

    // Modifier combos on body must also be ignored
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: " ", code: "Space", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "m", metaKey: true });
    fireEvent.keyDown(document.body, { key: "ArrowRight", altKey: true });

    expect(pauseSpy).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();
    expect(audio.volume).toBeCloseTo(0.8, 5);
    expect(audio.currentTime).toBe(20);
    expect(props.onNext).not.toHaveBeenCalled();
    expect(props.onPrevious).not.toHaveBeenCalled();
  });

  it("shares VolumeControl between FullPlayer and PlayerBar with synchronized mute and volume state", async () => {
    localStorage.setItem("discogenius-volume", "0.75");
    const { container } = renderPlayerBar();
    const player = screen.getByRole("region", { name: "Player" });
    const audio = container.querySelector("audio")!;

    fireEvent.click(within(player).getByRole("button", { name: "Open player" }));
    const full = await screen.findByRole("dialog", { name: "Now playing" });

    const fullMute = within(full).getByRole("button", { hidden: true, name: "Mute" });
    const fullSlider = within(full).getByRole("slider", { hidden: true, name: "Volume" }) as HTMLInputElement;
    expect(fullMute).toHaveAttribute("aria-pressed", "false");
    expect(fullSlider.value).toBe("75");

    fireEvent.click(fullMute);

    expect(audio.volume).toBe(0);
    expect(fullSlider.value).toBe("0");
    expect(within(full).getByRole("button", { hidden: true, name: "Mute" })).toHaveAttribute("aria-pressed", "true");
    expect(within(player).getByRole("button", { hidden: true, name: "Mute" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(within(full).getByRole("button", { hidden: true, name: "Mute" }));

    expect(audio.volume).toBeCloseTo(0.75, 5);
    expect(fullSlider.value).toBe("75");
    expect(within(full).getByRole("button", { hidden: true, name: "Mute" })).toHaveAttribute("aria-pressed", "false");
    expect(within(player).getByRole("button", { hidden: true, name: "Mute" })).toHaveAttribute("aria-pressed", "false");
  });
});
