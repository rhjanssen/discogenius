import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import TrackList from "./TrackList";

vi.mock("@/providers/themeContext", () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock("@/providers/PlayerContext", () => ({ usePlayer: () => ({ playingTrackId: null, toggle: vi.fn() }) }));

beforeEach(() => { Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 }); });

type Tracks = Parameters<typeof TrackList>[0]["tracks"];
const track = (id: string, extra: object = {}) => ({ id, title: `Track ${id}`, duration: 180, track_number: Number(id), ...extra });

function headers(tracks: object[]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter><TrackList tracks={tracks as Tracks} showQuality showLocalQuality /></MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
  return screen.getAllByRole("columnheader").map((header) => header.textContent).filter(Boolean);
}

it("leaves out the provider and file columns when no track fills them", () => {
  expect(headers([track("1"), track("2")])).toEqual(["#", "Title", "Time"]);
});

it("shows them as soon as one track has an offer or a file", () => {
  expect(headers([
    track("1", { remoteOffers: [{ slot: "stereo", provider: "tidal", providerTrackId: "5", quality: "LOSSLESS" }] }),
    track("2", { files: [{ id: 1, file_type: "track", quality: "LOSSLESS" }] }),
  ])).toEqual(["#", "Title", "Provider", "Local files", "Time"]);
});
