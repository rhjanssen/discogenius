import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { useArtistPage } from "@/hooks/useArtistPage";

let root: Root;

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

it("shows the sections of an artist from top to bottom, whichever answer comes first", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(api, "createGlobalEventStream").mockReturnValue({ close: vi.fn() } as unknown as EventSource);
  const answers = new Map<string, (value: unknown) => void>();
  vi.spyOn(api, "getArtistPage").mockImplementation(((_id: string, { section }: { section: string }) => (
    section === "identity"
      ? Promise.resolve({ artist: { id: "artist-1" } })
      : new Promise((resolve) => answers.set(section, resolve))
  )) as never);

  let shown: string[] = [];
  function Page() {
    shown = useArtistPage("artist-1").data?.rows.map((row: { title: string }) => row.title) ?? [];
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>));
  await vi.waitFor(() => expect([...answers.keys()].sort()).toEqual(["albums", "tracks", "videos"]));
  const answer = (section: string) => act(async () => {
    answers.get(section)!({ rows: [{ title: section }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  await answer("videos");
  expect(shown).toEqual([]);
  await answer("albums");
  expect(shown).toEqual(["albums"]);
  await answer("tracks");
  expect(shown).toEqual(["albums", "tracks", "videos"]);
});
