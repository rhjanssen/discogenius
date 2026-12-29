import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import type { DiscoverAlbumContract, PopularMusicContract, SimilarArtistContract } from "@contracts/discover";
import type { PlaylistContract, PlaylistDetailContract } from "@contracts/playlists";
import { PlayerContext } from "@/providers/PlayerContext";
import { api } from "@/services/api";
import DiscoverPage from "./DiscoverPage";

const album = (mbid: string): DiscoverAlbumContract => ({
  mbid, title: `Album ${mbid}`, artistName: "Bastille", artistMbid: "bastille", releaseDate: "2026-12-01", type: "Album", cover: null, monitored: false,
});

const mix: PlaylistContract = { provider: "tidal", category: "mix", listId: "mix:a/b", title: "My mix", image: null, trackCount: null, followed: false };
const popularTracks: PlaylistDetailContract = {
  ...mix, provider: "discogenius", listId: "popular-this-week", title: "Popular this week",
  providerName: "Discogenius", syncedAt: null, syncError: null, downloadMode: "off",
  tracks: Array.from({ length: 12 }, (_, index) => ({
    position: index + 1, providerTrackId: `recording-${index + 1}`, title: `Song ${index + 1}`, artistName: `Artist ${index + 1}`, providerArtistId: `artist-${index + 1}`,
    artistMbid: null, albumTitle: "", albumMbid: null, trackMbid: null, cover: null, duration: 0, state: "unknown" as const,
  })),
};

function renderPage(recent: DiscoverAlbumContract[], popular: PopularMusicContract, similar: SimilarArtistContract[] | Promise<SimilarArtistContract[]> = [], shelves: { followed?: PlaylistContract[] | Promise<PlaylistContract[]>; library?: PlaylistContract[]; forYou?: PlaylistContract[]; unavailable?: string[] } = {}) {
  vi.spyOn(api, "getFollowedReleases").mockResolvedValue({ recent, upcoming: [] });
  vi.spyOn(api, "getPopularMusic").mockResolvedValue(popular);
  vi.spyOn(api, "getSimilarArtists").mockImplementation(async () => ({ artists: await similar }));
  vi.spyOn(api, "getFollowedPlaylists").mockImplementation(async () => await (shelves.followed ?? []));
  vi.spyOn(api, "getAvailablePlaylists").mockResolvedValue({
    shelves: [
      ...(shelves.library ? [{ kind: "library" as const, playlists: shelves.library }] : []),
      ...(shelves.forYou ? [{ kind: "for-you" as const, playlists: shelves.forYou }] : []),
    ],
    unavailable: shelves.unavailable ?? [],
  });
  vi.spyOn(api, "getPlaylist").mockResolvedValue(popularTracks);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FluentProvider theme={webLightTheme}><PlayerContext.Provider value={{ playingTrackId: null, toggle: vi.fn() }}><MemoryRouter><DiscoverPage /></MemoryRouter></PlayerContext.Provider></FluentProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => { vi.restoreAllMocks(); });

it("adds an album or an artist only when you ask for it", async () => {
  const monitorAlbum = vi.spyOn(api, "monitorAlbum").mockResolvedValue(undefined);
  const monitorArtist = vi.spyOn(api, "monitorArtist").mockResolvedValue(undefined);
  renderPage([album("1")], {
    enabled: true, freshReleases: [], albums: [album("2"), { ...album("3"), monitored: true }],
    artists: [{ mbid: "a", name: "Bakermat", followed: false }, { mbid: "b", name: "Bastille", followed: true }],
  }, [{ mbid: "c", name: "The Doors", followed: false, similarTo: ["Lynyrd Skynyrd", "Queen"] }]);

  const popular = await screen.findByRole("region", { name: "Popular albums" });
  expect(await within(popular).findByRole("link", { name: /Album 2/ })).toHaveAttribute("href", "/album/2");
  expect(monitorAlbum).not.toHaveBeenCalled();
  const recent = screen.getByRole("region", { name: "New from your artists" });
  fireEvent.click(await within(recent).findByRole("button", { name: /monitor/i }));
  await waitFor(() => expect(monitorAlbum).toHaveBeenCalledWith("1", { allLibraries: true }, true));
  fireEvent.click(within(popular).getByRole("button", { name: "Monitor Album 2" }));
  await waitFor(() => expect(monitorAlbum).toHaveBeenCalledWith("2", { allLibraries: true }, true));
  fireEvent.click(within(popular).getByRole("button", { name: "Unmonitor Album 3" }));
  await waitFor(() => expect(monitorAlbum).toHaveBeenCalledWith("3", { allLibraries: true }, false));

  expect(screen.queryByRole("button", { name: "Monitor Bastille" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Monitor Bakermat" }));
  await waitFor(() => expect(monitorArtist).toHaveBeenCalledWith("a", expect.anything(), "Bakermat"));

  const suggested = await screen.findByRole("region", { name: "Artists you may like" });
  expect(await within(suggested).findByText("Like Lynyrd Skynyrd and Queen")).toBeInTheDocument();
  fireEvent.click(within(suggested).getByRole("button", { name: "Monitor The Doors" }));
  await waitFor(() => expect(monitorArtist).toHaveBeenCalledWith("c", expect.anything(), "The Doors"));
});

it("shows the playlists of every service together, and says which service did not answer", async () => {
  renderPage([], { enabled: false, freshReleases: null, albums: null, artists: null }, [], {
    followed: [{ ...mix, listId: "2", title: "Followed list", trackCount: 1 }], forYou: [mix], unavailable: ["Deezer"],
  });
  const following = await screen.findByRole("region", { name: "Playlists you follow" });
  expect(await within(following).findByText("TIDAL · 1 track")).toBeInTheDocument();
  const forYou = await screen.findByRole("region", { name: "Made for you" });
  expect(await within(forYou).findByRole("link", { name: /My mix/ })).toHaveAttribute("href", "/playlists/tidal/mix/mix%3Aa%2Fb");
  expect(screen.getByText(/Deezer did not answer/)).toBeInTheDocument();
  expect(api.getPlaylist, "popular tracks come from ListenBrainz, which is switched off").not.toHaveBeenCalled();
});

it("shows the first popular tracks, where you can monitor the artist", async () => {
  const monitorArtist = vi.spyOn(api, "monitorArtist").mockResolvedValue(undefined);
  renderPage([], { enabled: true, freshReleases: [], albums: [], artists: [] });
  const popular = await screen.findByRole("region", { name: "Popular tracks" });
  expect(await within(popular).findByText("Song 10")).toBeInTheDocument();
  expect(within(popular).queryByText("Song 11")).toBeNull();
  fireEvent.click(within(popular).getByRole("button", { name: "Monitor Artist 2" }));
  await waitFor(() => expect(monitorArtist).toHaveBeenCalledWith("artist-2", expect.anything(), "Artist 2"));
});

it("still shows your own artists when ListenBrainz does not answer", async () => {
  renderPage([album("1")], { enabled: true, freshReleases: null, albums: null, artists: null });
  expect(await screen.findByRole("region", { name: "New from your artists" })).toBeInTheDocument();
  expect(await screen.findByText(/some lists are missing/)).toBeInTheDocument();
});

it("does not mention ListenBrainz when it is switched off", async () => {
  renderPage([], { enabled: false, freshReleases: null, albums: null, artists: null });
  expect(await screen.findByText("Nothing new yet")).toBeInTheDocument();
  expect(screen.queryByText(/could not be reached/)).toBeNull();
});

it("says why it is empty and tries again when you ask", async () => {
  renderPage([], { enabled: true, freshReleases: null, albums: null, artists: null });
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(api.getPopularMusic).toHaveBeenCalledTimes(2));
  expect(screen.getByText(/ListenBrainz could not be reached/)).toBeInTheDocument();
});

it("keeps the place of a list that is still loading, and gives it up when nothing comes", async () => {
  let answer: (value: SimilarArtistContract[]) => void = () => {};
  renderPage([album("1")], { enabled: false, freshReleases: null, albums: null, artists: null }, new Promise((resolve) => { answer = resolve; }));
  await screen.findByRole("link", { name: /Album 1/ });
  const suggested = screen.getByRole("region", { name: "Artists you may like" });
  expect(within(suggested).getByLabelText("Loading cards")).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Popular albums" }), "ListenBrainz is switched off").toBeNull();
  answer([]);
  await waitFor(() => expect(screen.queryByRole("region", { name: "Artists you may like" })).toBeNull());
});

it("uses the 500px proxy for local album covers and keeps cover-proxy URLs unchanged", async () => {
  const localAlbum: DiscoverAlbumContract = {
    ...album("local-1"),
    cover: "/media-cover/Albums/local-1/cover.jpg?source=provider&rev=abc",
  };
  const proxiedAlbum: DiscoverAlbumContract = {
    ...album("proxy-1"),
    cover: "/media-cover-proxy/token/cover-250.jpg",
  };
  renderPage([localAlbum], { enabled: true, freshReleases: [proxiedAlbum], albums: [], artists: [] });

  const recent = await screen.findByRole("region", { name: "New from your artists" });
  const fresh = await screen.findByRole("region", { name: "Fresh releases" });
  await waitFor(() => {
    expect(recent.querySelector("img")).toHaveAttribute(
      "src",
      "/media-cover/Albums/local-1/cover-500.jpg?source=provider&rev=abc",
    );
    expect(fresh.querySelector("img")).toHaveAttribute(
      "src",
      "/media-cover-proxy/token/cover-250.jpg",
    );
  });
});

it("holds the place of followed playlists while loading, and drops the row when empty", async () => {
  let answer: (value: PlaylistContract[]) => void = () => {};
  renderPage([album("1")], { enabled: false, freshReleases: null, albums: null, artists: null }, [], {
    followed: new Promise((resolve) => { answer = resolve; }),
  });
  await screen.findByRole("link", { name: /Album 1/ });
  const following = screen.getByRole("region", { name: "Playlists you follow" });
  expect(within(following).getByLabelText("Loading cards")).toBeInTheDocument();
  answer([]);
  await waitFor(() => expect(screen.queryByRole("region", { name: "Playlists you follow" })).toBeNull());
});

it("derives a 2x2 track cover collage for discogenius library mixes with no playlist image", async () => {
  const libraryMix: PlaylistContract = {
    provider: "discogenius", category: "mix", listId: "weekly", title: "Weekly mix", image: null, trackCount: 4, followed: false,
  };
  vi.spyOn(api, "getFollowedReleases").mockResolvedValue({ recent: [], upcoming: [] });
  vi.spyOn(api, "getPopularMusic").mockResolvedValue({ enabled: false, freshReleases: null, albums: null, artists: null });
  vi.spyOn(api, "getSimilarArtists").mockResolvedValue({ artists: [] });
  vi.spyOn(api, "getFollowedPlaylists").mockResolvedValue([]);
  vi.spyOn(api, "getAvailablePlaylists").mockResolvedValue({ shelves: [{ kind: "library", playlists: [libraryMix] }], unavailable: [] });
  vi.spyOn(api, "getPlaylist").mockResolvedValue({
    ...popularTracks,
    ...libraryMix,
    tracks: [1, 2, 3, 4].map((position) => ({
      ...popularTracks.tracks[0],
      position,
      providerTrackId: `rec-${position}`,
      cover: `/media-cover/Albums/a${position}/cover.jpg`,
    })),
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FluentProvider theme={webLightTheme}><PlayerContext.Provider value={{ playingTrackId: null, toggle: vi.fn() }}><MemoryRouter><DiscoverPage /></MemoryRouter></PlayerContext.Provider></FluentProvider>
    </QueryClientProvider>,
  );

  const mixes = await screen.findByRole("region", { name: "Mixes from your library" });
  await waitFor(() => {
    const srcs = Array.from(mixes.querySelectorAll("img")).map((img) => img.getAttribute("src"));
    expect(srcs).toEqual([
      "/media-cover/Albums/a1/cover-500.jpg",
      "/media-cover/Albums/a2/cover-500.jpg",
      "/media-cover/Albums/a3/cover-500.jpg",
      "/media-cover/Albums/a4/cover-500.jpg",
    ]);
  });
});
