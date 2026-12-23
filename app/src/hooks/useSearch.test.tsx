import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { bestMatch, useSearch, type SearchResultItem } from "@/hooks/useSearch";
import type { SearchResponseContract } from "@contracts/catalog";

vi.mock("@/hooks/useToast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

function response(artists: Array<{ id: string; name: string }>): SearchResponseContract {
  return {
    success: true,
    remoteCatalogAvailable: true,
    results: {
      artists: artists.map((artist) => ({ ...artist, type: "artist", monitored: false, in_library: false })),
      albums: [],
      tracks: [],
      videos: [],
    },
  } as SearchResponseContract;
}

describe("useSearch", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  it("starts the remote catalog search without waiting for local results", async () => {
    let resolveLocal!: (value: SearchResponseContract) => void;
    const searchSpy = vi.spyOn(api, "search").mockImplementation((_query, _types, _limit, _signal, options) => {
      if (options?.remote) {
        return Promise.resolve(response([{ id: "bastille-mbid", name: "Bastille" }]));
      }
      return new Promise<SearchResponseContract>((resolve) => { resolveLocal = resolve; });
    });

    let hook: ReturnType<typeof useSearch> | null = null;
    function Probe() {
      hook = useSearch();
      return null;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = hook!.search("Bastille");
      await Promise.resolve();
    });

    expect(searchSpy).toHaveBeenCalledTimes(2);
    expect(searchSpy.mock.calls.map((call) => call[4])).toEqual([
      { remote: false },
      { remote: true, local: false },
    ]);
    expect(hook!.searchResults.artists.map((artist) => artist.name)).toEqual(["Bastille"]);

    await act(async () => {
      resolveLocal(response([{ id: "42", name: "Bastille (local)" }]));
      await pending;
    });

    expect(hook!.searchResults.artists.map((artist) => artist.name)).toEqual(["Bastille (local)", "Bastille"]);
    expect(hook!.isSearching).toBe(false);
  });
});

describe("useSearch results of both halves", () => {
  it("shows an artist nobody follows once, with the picture the catalog has", async () => {
    const artist = (imageId: string, subtitle: string | null) => ({
      ...response([]),
      results: {
        artists: [{ id: "bastille-mbid", name: "Bastille", type: "artist", monitored: false, in_library: false, imageId, subtitle }],
        albums: [], tracks: [], videos: [],
      },
    }) as unknown as SearchResponseContract;
    vi.spyOn(api, "search").mockImplementation((_query, _types, _limit, _signal, options) => Promise.resolve(
      options?.remote ? artist("/catalog.jpg", "British indie pop band") : artist("/not-stored.jpg", null),
    ));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let hook: ReturnType<typeof useSearch> | null = null;
    function Probe() {
      hook = useSearch();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>));

    await act(() => hook!.search("Bastille"));

    expect(hook!.searchResults.artists).toMatchObject([
      { id: "bastille-mbid", imageId: "/catalog.jpg", subtitle: "Artist · British indie pop band" },
    ]);
    act(() => root.unmount());
    vi.restoreAllMocks();
  });
});

describe("bestMatch", () => {
  const item = (type: SearchResultItem["type"], name: string, subtitle: string): SearchResultItem =>
    ({ id: name, providerId: name, name, type, subtitle, imageUrl: null });
  const results = [
    item("artist", "Bastille", "Artist · British indie pop band"),
    item("album", "Bad Blood", "Album · Bastille · 2012"),
    item("album", "No Bad Days", "Album · Bastille · 2022"),
    item("track", "Pompeii", "Track · Bastille · 3:35"),
  ];

  it.each([
    ["bastille", "Bastille"],
    ["bastille bad blood", "Bad Blood"],
    ["Bad Blood Bastille", "Bad Blood"],
    ["pompeii bastille", "Pompeii"],
    ["bad blood", "Bad Blood"],
  ])("answers %s with %s", (query, expected) => {
    expect(bestMatch(results, query)?.name).toBe(expected);
  });
});
