import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import type { MissingEditionContract } from "@contracts/wanted";
import { api } from "@/services/api";
import MissingPage from "./MissingPage";

vi.mock("@/hooks/useGlobalEvents", () => ({ useGlobalEvents: () => undefined }));

const edition = (id: number, values: Partial<MissingEditionContract>): MissingEditionContract => ({
  id,
  albumId: `album-${id}`,
  title: `Album ${id}`,
  editionTitle: null,
  artistName: "Bastille",
  cover: null,
  releaseDate: "2022-02-04",
  libraryName: "Stereo",
  slot: "stereo",
  totalTracks: 12,
  missingTracks: 12,
  availableTracks: 12,
  reason: "available",
  provider: "tidal",
  error: null,
  ...values,
});

function renderPage(items: MissingEditionContract[]) {
  vi.spyOn(api, "getMissingEditions").mockResolvedValue({ items, hasMore: false, nextOffset: items.length });
  mount();
}

function serviceLogin(connected: boolean) {
  vi.spyOn(api, "getAuthStatus").mockResolvedValue({
    connected, tokenExpired: false, refreshTokenExpired: false, remoteCatalogAvailable: true,
  } as Awaited<ReturnType<typeof api.getAuthStatus>>);
}

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter><MissingPage /></MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  serviceLogin(true);
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
});

it("says why each album is missing and offers a download only where that helps", async () => {
  renderPage([
    edition(1, {}),
    edition(2, { missingTracks: 3, availableTracks: 1 }),
    edition(3, { reason: "failed", error: "Rate limited" }),
    edition(4, { reason: "unavailable", availableTracks: 0, provider: null }),
    edition(5, { reason: "queued" }),
  ]);
  const row = async (title: string) => (await screen.findByText(title)).closest<HTMLElement>("[role=row]")!;

  expect(await row("Album 1")).toHaveTextContent("Available on TIDAL");
  expect(await row("Album 2")).toHaveTextContent("3 of 12 tracks");
  expect(await row("Album 2")).toHaveTextContent("TIDAL has 1 of these 3 tracks");
  expect(await row("Album 3")).toHaveTextContent("Download failed: Rate limited");
  expect(await row("Album 4")).toHaveTextContent("Not available from a connected service");
  expect(await row("Album 5")).toHaveTextContent("In the queue");
  for (const title of ["Album 4", "Album 5"]) {
    expect(within(await row(title)).queryByRole("button")).toBeNull();
  }

  const download = vi.spyOn(api, "downloadMissingEdition").mockResolvedValue(undefined);
  fireEvent.click(within(await row("Album 3")).getByRole("button", { name: "Try again: Album 3" }));
  await waitFor(() => expect(download).toHaveBeenCalledWith(3));
});

it("tells you when the library is complete", async () => {
  renderPage([]);
  expect(await screen.findByText("Nothing needs your attention")).toBeInTheDocument();
});

it("leaves out what is in the queue until you ask for it", async () => {
  renderPage([]);
  await screen.findByText("Nothing needs your attention");
  const list = vi.mocked(api.getMissingEditions);
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeQueued: false }));
  list.mockResolvedValue({ items: [edition(5, { reason: "queued" })], hasMore: false, nextOffset: 1 });
  fireEvent.click(screen.getByRole("button", { name: /filter/i }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Albums in the queue" }));
  expect(await screen.findByText("Album 5")).toBeInTheDocument();
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeQueued: true }));
});

it("walks past pages that hold nothing", async () => {
  vi.spyOn(api, "getMissingEditions")
    .mockResolvedValueOnce({ items: [], hasMore: true, nextOffset: 3000 })
    .mockResolvedValueOnce({ items: [edition(7, {})], hasMore: false, nextOffset: 3001 });
  mount();
  expect(await screen.findByText("Album 7")).toBeInTheDocument();
  expect(api.getMissingEditions).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 3000 }));
});

it("says so when the page after an empty one cannot be loaded", async () => {
  vi.spyOn(api, "getMissingEditions")
    .mockResolvedValueOnce({ items: [], hasMore: true, nextOffset: 3000 })
    .mockRejectedValue(new Error("Server unreachable"));
  mount();
  expect(await screen.findByText("Missing albums unavailable", undefined, { timeout: 5000 })).toBeInTheDocument();
});

it("does not pass the albums of one filter off as those of the other", async () => {
  renderPage([edition(1, {})]);
  await screen.findByText("Album 1");
  vi.mocked(api.getMissingEditions).mockReturnValue(new Promise(() => undefined));
  fireEvent.click(screen.getByRole("button", { name: /filter/i }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Albums in the queue" }));
  await waitFor(() => expect(screen.queryByText("Album 1")).toBeNull());
});

it("says that no service is connected, instead of that every album is unavailable", async () => {
  serviceLogin(false);
  renderPage([edition(1, { reason: "unavailable", availableTracks: 0, provider: null })]);
  expect(await screen.findByRole("button", { name: "Connect a service" })).toBeTruthy();
  expect(screen.queryByText("Not available from a connected service")).toBeNull();
  expect(screen.getByRole("button", { name: "Download all" }).getAttribute("aria-disabled")).toBe("true");
});

it("keeps artist and reason on one compact metadata line for mobile rows", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  renderPage([edition(1, { reason: "available", provider: "tidal" })]);
  const matches = await screen.findAllByText(
    (_content, element) => element?.tagName === "DIV" && element.textContent === "Bastille · Available on TIDAL",
  );
  expect(matches.length).toBeGreaterThanOrEqual(1);
});

it("confirms before queueing Download all and aborts on Cancel", async () => {
  renderPage([edition(1, { reason: "available", provider: "tidal" })]);
  await screen.findByText("Album 1");
  const runTask = vi.spyOn(api, "runSystemTask").mockResolvedValue({ id: 42 });

  const downloadAllButton = screen.getByRole("button", { name: "Download all" });
  fireEvent.click(downloadAllButton);

  expect(runTask).not.toHaveBeenCalled();
  const dialog = await screen.findByRole("dialog", { hidden: true });
  expect(within(dialog).getByText("Download all missing albums?")).toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", hidden: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  expect(runTask).not.toHaveBeenCalled();

  fireEvent.click(downloadAllButton);
  const confirmDialog = await screen.findByRole("dialog", { hidden: true });
  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Download all", hidden: true }));

  await waitFor(() => expect(runTask).toHaveBeenCalledWith("download-missing"));
  expect(runTask).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
});
