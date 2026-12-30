import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import TrackList from "./TrackList";

vi.mock("@/providers/themeContext", async (original) => ({ ...(await original<object>()), useTheme: () => ({ isDarkMode: false }) }));
vi.mock("@/providers/PlayerContext", () => ({ usePlayer: () => ({ playingTrackId: null, toggle: vi.fn() }) }));

beforeEach(() => { Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 }); });

type Tracks = Parameters<typeof TrackList>[0]["tracks"];
const track = (id: string, extra: object = {}) => ({ id, title: `Track ${id}`, duration: 180, track_number: Number(id), ...extra });

function headers(tracks: object[], props: Partial<Parameters<typeof TrackList>[0]> = {}) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter><TrackList tracks={tracks as Tracks} {...props} /></MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
  return screen.getAllByRole("columnheader").map((header) => header.textContent).filter(Boolean);
}

it("leaves out the quality column when no track fills it", () => {
  expect(headers([track("1"), track("2")])).toEqual(["#", "Title", "Time"]);
});

it.each([1440, 390])("shows the quality of the file, and without one what the service offers (%i px wide)", (width) => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  const remoteOffers = [{ slot: "stereo", provider: "tidal", providerTrackId: "5", quality: "HIRES_LOSSLESS" }];
  const shown = headers([track("1", { remoteOffers, files: [{ id: 1, file_type: "track", quality: "LOSSLESS" }] }), track("2", { remoteOffers })]);
  expect(shown.includes("Quality")).toBe(width === 1440);
  for (const [label, quality] of [["Library file quality", "HIGH"], ["Quality on the service", "MAX"]]) {
    expect(new Set(screen.getAllByLabelText(label).map((cell) => cell.textContent))).toEqual(new Set([quality]));
  }
});

it.each([true, false])("tells in the track info what the service offers beside the file (offers in the list: %s)", async (inList) => {
  const remoteOffers = [{ slot: "stereo", provider: "tidal", providerTrackId: "5", quality: "HIRES_LOSSLESS" }];
  const getTrack = vi.spyOn(api, "getTrack").mockResolvedValue({ id: "1", remoteOffers });
  headers([track("1", { is_downloaded: true, remoteOffers: inList ? remoteOffers : [], files: [{ id: 1, file_type: "track", quality: "LOSSLESS" }] })]);
  expect(getTrack).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /info/i }));
  expect((await screen.findByText("Available from")).parentElement).toHaveTextContent("MAX");
  expect(getTrack).toHaveBeenCalledTimes(inList ? 0 : 1);
  getTrack.mockRestore();
});

it("has an artist column on an artist's page only when somebody else plays", () => {
  const by = (...names: string[]) => track("1", { artist_name: "Sting", artist_credits: names.map((name) => ({ id: name, name, join_phrase: "" })) });
  const onStingsPage = { showArtist: true, contextArtistName: "Sting" };
  expect(headers([by("Sting")], onStingsPage)).not.toContain("Artist");
  cleanup();
  expect(headers([by("The Police")], onStingsPage)).toContain("Artist");
  cleanup();
  expect(headers([by("Sting", "Shaggy")], onStingsPage)).toContain("Artist");
});

it("shows the artist's picture in a list of many artists, and only the names on the page of one", () => {
  const tracks = [track("1", { artist_name: "Gorillaz", artist_credits: [{ id: "g", name: "Gorillaz", join_phrase: " feat. " }, { id: "b", name: "Beck", join_phrase: "" }] })];
  const pictures = () => document.querySelectorAll('img[src^="/media-cover/"]').length;

  headers(tracks, { showArtist: true });
  expect(pictures()).toBe(1);
  cleanup();

  headers(tracks, { showArtist: true, contextArtistName: "Gorillaz" });
  expect(pictures()).toBe(0);
  expect(screen.getByRole("button", { name: "Beck" })).toBeInTheDocument();
});
