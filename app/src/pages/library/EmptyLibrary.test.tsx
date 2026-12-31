import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { EmptyLibrary } from "./EmptyLibrary";

vi.mock("@/hooks/useStatusOverview", () => ({ useStatusOverview: () => ({ taskQueueStats: [] }) }));

const service = (name: string, authenticated: boolean) => ({ id: name.toLowerCase(), name, authenticated, capabilities: { followedArtists: true } });

function show(...services: Array<ReturnType<typeof service>>) {
  vi.spyOn(api, "getStreamingProviders").mockResolvedValue({ providers: services, defaultProviderId: "tidal" } as never);
  const Address = () => <output>{useLocation().pathname}</output>;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter><EmptyLibrary onImported={() => {}} /><Address /></MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(api, "getQualityConfig").mockResolvedValue({ audio_quality: "high" } as never);
  vi.spyOn(api, "getMetadataConfig").mockResolvedValue({} as never);
  vi.spyOn(api, "getNamingConfig").mockResolvedValue({} as never);
  vi.spyOn(api, "getPathConfig").mockResolvedValue({ music_path: "/library/music" } as never);
  vi.spyOn(api, "getCurationConfig").mockResolvedValue({ include_other: false, include_broadcast: false, include_live: true } as never);
});

afterEach(() => { vi.restoreAllMocks(); });

it("shows a new user the settings that decide what happens, and leads to the first service", async () => {
  show(service("TIDAL", false), service("Deezer", false));
  expect(await screen.findByText("/library/music")).toBeInTheDocument();
  expect(await screen.findByText(/^High\. Lossless, CD quality/)).toBeInTheDocument();
  expect(await screen.findByText("Albums, EPs, Singles, Live")).toBeInTheDocument();
  expect(await screen.findByText(/^None connected\./)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Import artists you follow" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Connect streaming service" }));
  expect(screen.getByRole("status")).toHaveTextContent("/settings/streaming-providers");
});

it("offers to import the followed artists once a service is connected", async () => {
  show(service("TIDAL", true), service("Deezer", true));
  expect(await screen.findByText("TIDAL, Deezer")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Import artists you follow" })).toBeInTheDocument();
});
