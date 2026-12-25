import { useContext } from "react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackListItem } from "@/types/track-list";
import { api } from "@/services/api";
import { PlayerBarContext, usePlayer } from "./PlayerContext";
import { PlayerProvider } from "./PlayerProvider";

vi.mock("@/providers/UltraBlurContext", () => ({ useUltraBlurContext: () => ({ layers: [], setPlayingArtwork: () => undefined }) }));

const track = (id: number): TrackListItem => ({
  id: `track-${id}`,
  title: `Song ${id}`,
  artist_name: "Bastille",
  duration: 180,
  is_downloaded: true,
  files: [{ id, file_type: "track" }] as TrackListItem["files"],
});
const album = [track(1), track(2), track(3)];

function Page() {
  const { toggle, playingTrackId } = usePlayer();
  return (
    <>
      <button onClick={() => toggle("track-2", album)}>Play the second song</button>
      <button onClick={() => toggle("slow", [{ ...track(9), id: "slow", files: [] }])}>Play a song that has to load</button>
      <output>{playingTrackId ?? "nothing"}</output>
      {useContext(PlayerBarContext)}
    </>
  );
}

const audioSource = (container: HTMLElement) => container.querySelector("audio")?.getAttribute("src") ?? "";

describe("PlayerProvider", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
    vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue();
    vi.spyOn(api, "getFileWaveform").mockResolvedValue({ levels: [] });
  });

  it("goes on with the next song of the list and closes after the last one", async () => {
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    expect(screen.queryByRole("region", { name: "Player" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Play the second song"));
    const player = await screen.findByRole("region", { name: "Player" });
    expect(within(player).getByText("Song 2")).toBeInTheDocument();
    expect(audioSource(container)).toContain("/mediaFile/stream/2");

    fireEvent.ended(container.querySelector("audio")!);
    await waitFor(() => expect(within(player).getByText("Song 3")).toBeInTheDocument());
    expect(audioSource(container)).toContain("/mediaFile/stream/3");
    expect(within(player).getByRole("button", { name: "Next track" })).toBeDisabled();

    fireEvent.ended(container.querySelector("audio")!);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("nothing"));
    expect(screen.queryByRole("region", { name: "Player" })).not.toBeInTheDocument();
  });

  it("gives the seek bar the shape of the song, and a plain line when it cannot be read", async () => {
    vi.spyOn(api, "getFileWaveform").mockImplementation(async (fileId) => ({ levels: fileId === 2 ? [0.2, 1, 0.5] : [] }));
    render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    const player = await screen.findByRole("region", { name: "Player" });
    const bar = () => within(player).getByRole("slider", { name: "Seek audio" }).firstElementChild as HTMLElement;
    await waitFor(() => expect(bar().style.maskImage).toContain("svg"));
    fireEvent.click(within(player).getByRole("button", { name: "Next track" }));
    await waitFor(() => expect(bar().style.maskImage).toBe(""));
  });

  it("shows the lyrics at the position of the song, moves to a line and plays on from the list", async () => {
    vi.spyOn(api, "getFileLyrics").mockImplementation(async (fileId) => (fileId === 2
      ? { synchronized: true, lines: [{ time: 10, text: "Verse" }, { time: 30, text: "Chorus" }] }
      : { synchronized: false, lines: [] }));
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    const player = await screen.findByRole("region", { name: "Player" });
    const audio = container.querySelector("audio")!;
    fireEvent.click(within(player).getByRole("button", { name: "Lyrics" }));
    const verse = await within(player).findByRole("button", { name: "Verse" });
    const chorus = within(player).getByRole("button", { name: "Chorus" });
    expect(verse).not.toHaveAttribute("aria-current");

    audio.currentTime = 12;
    fireEvent.timeUpdate(audio);
    expect(verse).toHaveAttribute("aria-current", "true");
    fireEvent.click(chorus);
    expect(audio.currentTime).toBe(30);
    expect(chorus).toHaveAttribute("aria-current", "true");

    fireEvent.click(within(player).getByRole("button", { name: "Up next" }));
    expect(chorus).not.toBeInTheDocument();
    fireEvent.click(within(player).getByRole("button", { name: /Song 3/ }));
    await waitFor(() => expect(audioSource(container)).toContain("/mediaFile/stream/3"));
    expect(within(player).getByText("This is the last song of the list.")).toBeInTheDocument();
    fireEvent.click(within(player).getByRole("button", { name: "Lyrics" }));
    expect(await within(player).findByText("This song has no lyrics.")).toBeInTheDocument();
  });

  it("gives only a real break in the lyrics a line of its own", async () => {
    vi.spyOn(api, "getFileLyrics").mockResolvedValue({
      synchronized: true,
      lines: [{ time: 0, text: "" }, { time: 12, text: "Verse" }, { time: 15, text: "" }, { time: 17, text: "Chorus" }, { time: 30, text: "" }],
    });
    render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    const player = await screen.findByRole("region", { name: "Player" });
    fireEvent.click(within(player).getByRole("button", { name: "Lyrics" }));
    const chorus = await within(player).findByRole("button", { name: "Chorus" });
    expect([...chorus.parentElement!.children].map((line) => line.textContent)).toEqual(["♪", "Verse", "Chorus"]);
  });

  it("starts the lyrics of the next song at the top", async () => {
    const scrolled: Array<number | undefined> = [];
    Element.prototype.scrollTo = function (options?: ScrollToOptions | number) { scrolled.push((options as ScrollToOptions).top); };
    // jsdom does no layout and has no offsetParent.
    Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, value: document.body });
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(400);
    vi.spyOn(api, "getFileLyrics").mockImplementation(async (fileId) => ({
      synchronized: true, lines: [{ time: 10, text: `Verse ${fileId}` }],
    }));
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    try {
      fireEvent.click(screen.getByText("Play the second song"));
      const player = await screen.findByRole("region", { name: "Player" });
      fireEvent.click(within(player).getByRole("button", { name: "Lyrics" }));
      await within(player).findByRole("button", { name: "Verse 2" });
      const audio = container.querySelector("audio")!;
      audio.currentTime = 12;
      fireEvent.timeUpdate(audio);
      expect(scrolled.at(-1)).toBe(400);
      fireEvent.click(within(player).getByRole("button", { name: "Next track" }));
      await within(player).findByRole("button", { name: "Verse 3" });
      expect(scrolled.at(-1)).toBe(0);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollTo;
      Reflect.deleteProperty(HTMLElement.prototype, "offsetParent");
      vi.restoreAllMocks();
    }
  });

  it("keeps the old list until the new song plays, and does not drop that song when the old one ends", async () => {
    let load = (_files: unknown) => {};
    vi.spyOn(api, "getTrackFiles").mockReturnValue(new Promise((resolve) => { load = resolve; }) as never);
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    const player = await screen.findByRole("region", { name: "Player" });
    fireEvent.click(screen.getByText("Play a song that has to load"));
    expect(within(player).getByRole("button", { name: "Next track" })).toBeEnabled();

    fireEvent.ended(container.querySelector("audio")!);
    load({ items: [{ id: 9, file_type: "track" }] });
    expect(await screen.findByText("Song 9")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next track" })).toBeDisabled();
  });

  it("closes when the old song has ended and the new one cannot be loaded", async () => {
    let fail = (_error: Error) => {};
    vi.spyOn(console, "error").mockReturnValue();
    vi.spyOn(api, "getTrackFiles").mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }) as never);
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    await screen.findByRole("region", { name: "Player" });
    fireEvent.click(screen.getByText("Play a song that has to load"));
    fireEvent.ended(container.querySelector("audio")!);
    fail(new Error("offline"));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Player" })).not.toBeInTheDocument());
  });

  it("starts the song over, and goes to the previous one from its first seconds", async () => {
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    const back = await screen.findByRole("button", { name: "Previous track" });
    const audio = container.querySelector("audio")!;
    const playTo = (seconds: number) => {
      audio.currentTime = seconds;
      fireEvent.timeUpdate(audio);
    };
    playTo(60);
    fireEvent.click(back);
    expect(audio.currentTime).toBe(0);
    expect(screen.getByText("Song 2")).toBeInTheDocument();

    playTo(2);
    fireEvent.click(back);
    expect(await screen.findByText("Song 1")).toBeInTheDocument();
    playTo(2);
    fireEvent.click(screen.getByRole("button", { name: "Previous track" }));
    expect(audio.currentTime).toBe(0);
    expect(screen.getByText("Song 1")).toBeInTheDocument();
  });
});
