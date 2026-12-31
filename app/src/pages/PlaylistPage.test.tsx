import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import type { PlaylistDetailContract, PlaylistTrackContract } from "@contracts/playlists";
import { Toaster } from "@/components/ui/toaster";
import { UltraBlurContext, type UltraBlurContextValue } from "@/providers/UltraBlurContext";
import { ThemeProviderContext, type ThemeProviderState } from "@/providers/themeContext";
import { PlayerContext } from "@/providers/PlayerContext";
import { api } from "@/services/api";
import { ACTIVITY_REFRESH_EVENT } from "@/utils/appEvents";
import { getPlaylistPath } from "@/utils/playlistPath";
import PlaylistPage from "./PlaylistPage";

const track = (position: number, title: string, extra: Partial<PlaylistTrackContract>): PlaylistTrackContract => ({
  position, providerTrackId: `at-tidal-${position}`, title, artistName: "Bakermat", providerArtistId: "77", artistMbid: null, albumTitle: "Album", albumMbid: null, trackMbid: null,
  cover: null, duration: 200, state: "unknown", ...extra,
});

const mix: PlaylistDetailContract = {
  provider: "tidal", category: "mix", listId: "mix:a/b", title: "My mix", image: null, trackCount: 4, followed: false,
  providerName: "TIDAL", syncedAt: null, syncError: null, downloadMode: "off",
  tracks: [
    track(1, "Owned", { state: "downloaded", albumMbid: "album-1", trackMbid: "track-1" }),
    track(2, "Known", { state: "available", albumMbid: "album-2", trackMbid: "track-2" }),
    track(3, "New", {}),
    track(4, "Rare", { artistName: "Bastille", artistMbid: "bastille" }),
  ],
};

const toggle = vi.fn();
const theme: ThemeProviderState = {
  theme: "light", setTheme: vi.fn(), isDarkMode: false, accentColor: "orange", setAccentColor: vi.fn(),
  artworkColors: "both", setArtworkColors: vi.fn(), seekBarShape: "bars", setSeekBarShape: vi.fn(), brandKeyColor: null, setBrandKeyColor: vi.fn(),
};
const ultraBlur: UltraBlurContextValue = {
  colors: null, artworkUrl: undefined, layers: [], isLoading: false,
  claimAmbience: vi.fn(() => () => undefined), setArtwork: vi.fn(), setArtworkFromImage: vi.fn(), setPlayingArtwork: vi.fn(),
};

function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FluentProvider theme={webLightTheme}>
        <Toaster />
        <ThemeProviderContext.Provider value={theme}><UltraBlurContext.Provider value={ultraBlur}><PlayerContext.Provider value={{ playingTrackId: null, toggle }}><MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/playlists/:provider/:category/:listId" element={<PlaylistPage />} />
            <Route path="/discover" element={<div data-testid="discover-route">Discover</div>} />
          </Routes>
        </MemoryRouter></PlayerContext.Provider></UltraBlurContext.Provider></ThemeProviderContext.Provider>
      </FluentProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => { vi.restoreAllMocks(); });

it("colours the page after the cover, as the page of an album does", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue({ ...mix, image: "/media-cover-proxy/token/mix.jpg" });
  open(getPlaylistPath(mix));
  await waitFor(() => expect(ultraBlur.setArtwork).toHaveBeenCalledWith("/media-cover-proxy/token/mix.jpg"));
  expect(ultraBlur.claimAmbience).toHaveBeenCalled();
});

it("plays the whole list: your own files, and the rest from the service", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue(mix);
  open(getPlaylistPath(mix));
  fireEvent.click(await screen.findByRole("button", { name: "Play" }));
  expect(toggle).toHaveBeenCalledWith("track-1", [
    expect.objectContaining({ id: "track-1", is_downloaded: true }),
    expect.objectContaining({ id: "track-2", is_downloaded: false, preview_provider: "tidal", preview_provider_track_id: "at-tidal-2" }),
    expect.objectContaining({ title: "New", preview_provider_track_id: "at-tidal-3" }),
    expect.objectContaining({ title: "Rare" }),
  ]);
  fireEvent.click(screen.getAllByRole("button", { name: "Play track" })[2]);
  expect(toggle).toHaveBeenLastCalledWith("tidal:3", expect.anything());
});

it("plays the songs of an own list that no service was asked for yet", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue({ ...mix, provider: "discogenius" });
  open(getPlaylistPath({ ...mix, provider: "discogenius" }));
  fireEvent.click((await screen.findAllByRole("button", { name: "Play track" }))[2]);
  expect(toggle).toHaveBeenLastCalledWith("discogenius:3", expect.arrayContaining([
    expect.objectContaining({ id: "discogenius:3", title: "New", artist_name: "Bakermat", preview_provider_track_id: "at-tidal-3" }),
  ]));
});

it("downloads a known track, and adds the artist of an unknown one", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue(mix);
  const addToQueue = vi.spyOn(api, "addToQueue").mockResolvedValue({ id: 1, message: "" });
  const importArtists = vi.spyOn(api, "importArtists").mockResolvedValue({ commandId: 2 });
  open(getPlaylistPath(mix));

  expect(await screen.findByText(/1 of 4 tracks in your library/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Download Owned" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Monitor Bastille" }), "you follow this artist already").toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Download Known" }));
  await waitFor(() => expect(addToQueue).toHaveBeenCalledWith(null, "track", null, expect.objectContaining({
    releaseGroupMbid: "album-2", canonicalTrackMbid: "track-2", listedAs: { provider: "tidal", providerTrackId: "at-tidal-2" },
  })));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Download Known" })).toBeNull());

  fireEvent.click(screen.getByRole("button", { name: "Monitor Bakermat" }));
  await waitFor(() => expect(importArtists).toHaveBeenCalledWith({
    providerId: "tidal", category: "mix", listId: "mix:a/b", artistIds: ["77"],
  }));
});

it("asks what to download when you follow a playlist, and offers a refresh afterwards", async () => {
  const getPlaylist = vi.spyOn(api, "getPlaylist").mockResolvedValue(mix);
  const followPlaylist = vi.spyOn(api, "followPlaylist").mockImplementation(async () => {
    const followed = { ...mix, followed: true, syncedAt: "2026-12-24 08:00:00" };
    getPlaylist.mockResolvedValue(followed);
    return followed;
  });
  open(getPlaylistPath(mix));
  fireEvent.click(await screen.findByRole("button", { name: "Follow" }));
  expect(followPlaylist).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /Albums these tracks are on/ }));
  expect(await screen.findByRole("button", { name: "Refresh" })).toBeInTheDocument();
  expect(followPlaylist).toHaveBeenCalledWith({ provider: "tidal", category: "mix", listId: "mix:a/b" }, "albums");
});

it("lets you choose what happens to new tracks of a followed playlist", async () => {
  const followed = { ...mix, followed: true };
  const getPlaylist = vi.spyOn(api, "getPlaylist").mockResolvedValue(followed);
  const followPlaylist = vi.spyOn(api, "followPlaylist").mockImplementation(async () => {
    getPlaylist.mockResolvedValue({ ...followed, downloadMode: "artists" });
    return { ...followed, downloadMode: "artists" };
  });
  open(getPlaylistPath(mix));
  fireEvent.click(await screen.findByRole("button", { name: "Downloads: nothing" }));
  expect(await screen.findByRole("menuitemradio", { name: /^Nothing/ })).toBeChecked();
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Everything by these artists/ }));
  await waitFor(() => expect(followPlaylist).toHaveBeenCalledWith({ provider: "tidal", category: "mix", listId: "mix:a/b" }, "artists"));
  expect(await screen.findByRole("button", { name: "Downloads: artists" })).toBeInTheDocument();
});

it("keeps artist and status on one compact metadata line for mobile rows", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue(mix);
  open(getPlaylistPath(mix));
  const matches = await screen.findAllByText(
    (_content, element) => element?.tagName === "DIV" && element.textContent === "Bakermat · Artist not in your library",
  );
  expect(matches.length).toBeGreaterThanOrEqual(1);
});

it("derives a 2x2 collage and UltraBlur artwork from track covers when a library mix has no image", async () => {
  const weekly: PlaylistDetailContract = {
    ...mix,
    provider: "discogenius",
    providerName: "Discogenius",
    listId: "weekly",
    image: null,
    tracks: [1, 2, 3, 4].map((position) =>
      track(position, `Song ${position}`, { cover: `/media-cover/Albums/a${position}/cover.jpg` }),
    ),
  };
  vi.spyOn(api, "getPlaylist").mockResolvedValue(weekly);
  open(getPlaylistPath(weekly));
  await waitFor(() => expect(ultraBlur.setArtwork).toHaveBeenCalledWith("/media-cover/Albums/a1/cover.jpg"));
  expect(ultraBlur.claimAmbience).toHaveBeenCalled();
  await waitFor(() => {
    const collage = document.querySelector("[aria-hidden='true'] img");
    expect(collage).not.toBeNull();
    const srcs = Array.from(document.querySelectorAll("div[aria-hidden='true'] > img")).map((img) => img.getAttribute("src"));
    expect(srcs).toEqual([
      "/media-cover/Albums/a1/cover-500.jpg",
      "/media-cover/Albums/a2/cover-500.jpg",
      "/media-cover/Albums/a3/cover-500.jpg",
      "/media-cover/Albums/a4/cover-500.jpg",
    ]);
  });
});

it("falls back to the first track cover when fewer than four unique covers exist", async () => {
  const shortMix: PlaylistDetailContract = {
    ...mix,
    provider: "discogenius",
    providerName: "Discogenius",
    listId: "new",
    image: null,
    tracks: [
      track(1, "One", { cover: "/media-cover/Albums/only/cover.jpg" }),
      track(2, "Two", { cover: "/media-cover/Albums/only/cover.jpg" }),
    ],
  };
  vi.spyOn(api, "getPlaylist").mockResolvedValue(shortMix);
  open(getPlaylistPath(shortMix));
  await waitFor(() => expect(ultraBlur.setArtwork).toHaveBeenCalledWith("/media-cover/Albums/only/cover.jpg"));
  expect(document.querySelector("img[src='/media-cover/Albums/only/cover.jpg']")).not.toBeNull();
});

it("dispatches activity refresh and shows Fluent confirmation toasts on Follow and Refresh even when nothing is downloaded", async () => {
  const followed = { ...mix, followed: true, downloadMode: "off" as const, syncedAt: "2026-12-24 08:00:00" };
  const getPlaylist = vi.spyOn(api, "getPlaylist").mockResolvedValue(mix);
  vi.spyOn(api, "followPlaylist").mockImplementation(async () => {
    getPlaylist.mockResolvedValue(followed);
    return followed;
  });
  const onActivityRefresh = vi.fn();
  window.addEventListener(ACTIVITY_REFRESH_EVENT, onActivityRefresh);

  try {
    open(getPlaylistPath(mix));
    fireEvent.click(await screen.findByRole("button", { name: "Follow" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Nothing/ }));
    expect(await screen.findByText("Following My mix")).toBeInTheDocument();
    expect(onActivityRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("My mix refreshed")).toBeInTheDocument();
    expect(onActivityRefresh).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener(ACTIVITY_REFRESH_EVENT, onActivityRefresh);
  }
});

it("filters visible tracks by status, preserves the full playback queue, and restores all tracks via Clear filters", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue(mix);
  open(getPlaylistPath(mix));

  expect(await screen.findByText("Owned")).toBeInTheDocument();
  expect(screen.getByText("Known")).toBeInTheDocument();
  expect(screen.getByText("New")).toBeInTheDocument();
  expect(screen.getByText("Rare")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Filters" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "In your library" }));

  expect(screen.getByRole("button", { name: "Filters (1)" })).toBeInTheDocument();
  expect(screen.getByText("Owned")).toBeInTheDocument();
  expect(screen.queryByText("Known")).toBeNull();
  expect(screen.queryByText("New")).toBeNull();
  expect(screen.queryByText("Rare")).toBeNull();

  // Playing a filtered row still sends the full playlist playback queue.
  fireEvent.click(screen.getByRole("button", { name: "Play track" }));
  expect(toggle).toHaveBeenLastCalledWith("track-1", expect.arrayContaining([
    expect.objectContaining({ id: "track-1" }),
    expect.objectContaining({ id: "track-2" }),
    expect.objectContaining({ title: "New" }),
    expect.objectContaining({ title: "Rare" }),
  ]));
  expect(toggle.mock.calls.at(-1)?.[1]).toHaveLength(4);

  // Filtering to a status with no tracks shows the empty state while preserving full-list playback.
  fireEvent.click(screen.getByRole("button", { name: "Filters (1)" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "In your library" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Wanted" }));

  expect(screen.getByText("No matching tracks")).toBeInTheDocument();
  expect(screen.queryByText("Owned")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  expect(toggle.mock.calls.at(-1)?.[1]).toHaveLength(4);

  // 1-click Clear filters restores all tracks.
  fireEvent.click(screen.getByRole("button", { name: "Filters (1)" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Clear filters" }));

  expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
  expect(screen.getByText("Owned")).toBeInTheDocument();
  expect(screen.getByText("Known")).toBeInTheDocument();
  expect(screen.getByText("New")).toBeInTheDocument();
  expect(screen.getByText("Rare")).toBeInTheDocument();
});

it("confirms before unfollowing, aborts on Cancel, and unfollows only after confirmation", async () => {
  vi.spyOn(api, "getPlaylist").mockResolvedValue({ ...mix, followed: true });
  let resolveUnfollow!: () => void;
  const unfollowPlaylist = vi.spyOn(api, "unfollowPlaylist").mockImplementation(
    () => new Promise<void>((resolve) => { resolveUnfollow = resolve; }),
  );
  open(getPlaylistPath(mix));

  fireEvent.click(await screen.findByRole("button", { name: "Unfollow" }));
  expect(unfollowPlaylist).not.toHaveBeenCalled();

  const dialog = await screen.findByRole("dialog", { hidden: true });
  expect(dialog).toHaveTextContent("Unfollow My mix?");
  expect(dialog).toHaveTextContent(/stop refreshing/i);
  expect(dialog).toHaveTextContent(/media servers/i);
  expect(dialog).toHaveTextContent(/library/i);

  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", hidden: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  expect(unfollowPlaylist).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Unfollow" }));
  const confirmDialog = await screen.findByRole("dialog", { hidden: true });
  const confirmButton = within(confirmDialog).getByRole("button", { name: "Unfollow", hidden: true });
  const cancelButton = within(confirmDialog).getByRole("button", { name: "Cancel", hidden: true });
  fireEvent.click(confirmButton);

  await waitFor(() => expect(unfollowPlaylist).toHaveBeenCalledTimes(1));
  expect(unfollowPlaylist).toHaveBeenCalledWith({ provider: "tidal", category: "mix", listId: "mix:a/b" });
  expect(confirmButton).toBeDisabled();
  expect(cancelButton).toBeDisabled();

  resolveUnfollow();
  expect(await screen.findByTestId("discover-route")).toBeInTheDocument();
});
