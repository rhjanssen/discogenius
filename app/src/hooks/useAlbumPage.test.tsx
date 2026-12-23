import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { useAlbumPage } from "@/hooks/useAlbumPage";

let root: Root;

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

it("shows the edition curation picked while the album page is open", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let send!: (type: string, data: unknown) => void;
  vi.spyOn(api, "createGlobalEventStream").mockImplementation((onEvent) => {
    send = onEvent as typeof send;
    return { close: vi.fn() } as unknown as EventSource;
  });
  vi.spyOn(api, "getAlbumPage").mockResolvedValue({ album: { id: "album-1" }, tracks: [], otherVersions: [] } as never);
  const availability = vi.spyOn(api, "getAlbumLibraryAvailability").mockResolvedValue({ libraries: [], releases: [] } as never);

  function Page() {
    useAlbumPage("album-1");
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>));
  expect(availability).toHaveBeenCalledTimes(1);

  await act(async () => send("library.updated", { reason: "album-monitored", releaseGroupMbids: ["album-2"] }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 450)));
  expect(availability).toHaveBeenCalledTimes(1);

  await act(async () => send("library.updated", { reason: "library-curated", libraryIds: [1] }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 450)));
  expect(availability).toHaveBeenCalledTimes(2);
});
