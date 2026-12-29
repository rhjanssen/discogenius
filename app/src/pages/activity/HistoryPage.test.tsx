import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { FileHistoryItemContract } from "@contracts/history";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueueItemContract } from "@contracts/status";
import { ThemeProviderContext, type ThemeProviderState } from "@/providers/themeContext";

const LIGHT_THEME = {
  theme: "light",
  setTheme: () => undefined,
  isDarkMode: false,
  accentColor: "orange",
  setAccentColor: () => undefined,
  artworkColors: "both",
  setArtworkColors: () => undefined,
  seekBarShape: "bars",
  setSeekBarShape: () => undefined,
  brandKeyColor: null,
  setBrandKeyColor: () => undefined,
} satisfies ThemeProviderState;

const RAW_ERROR = "[ImportDownload] Canonical audio tags were not applied for album 433171891: 1 file(s) missing";

const failed: QueueItemContract = {
  id: 42288,
  url: null,
  type: "album",
  provider: "apple-music",
  providerId: "433171891",
  path: null,
  status: "failed",
  progress: 0,
  error: RAW_ERROR,
  failure: {
    category: "import",
    summary: "Import incomplete: 1 file(s) went missing before tagging",
    hint: "Rescan this artist's folder, then retry.",
    action: null,
    detail: RAW_ERROR,
  },
  created_at: "2026-11-21T18:00:00Z",
  updated_at: "2026-11-21T18:08:00Z",
  completed_at: "2026-11-21T18:08:00Z",
  title: "Liverpool Rain",
  artist: "Racoon",
};

const feed = vi.hoisted(() => ({ items: [] as unknown[], retryItem: vi.fn() }));

vi.mock("@/hooks/useQueueHistoryFeed", () => ({
  useQueueHistoryFeed: () => ({
    queueHistoryItems: feed.items,
    hasMoreQueueHistory: false,
    isLoadingMoreQueueHistory: false,
    isQueueHistoryInitialLoading: false,
    hasQueueHistoryRefreshError: false,
  }),
}));

vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({ retryItem: feed.retryItem }),
}));

const files = vi.hoisted(() => ({ getFileHistory: vi.fn() }));
vi.mock("@/services/api", () => ({ api: files }));
vi.mock("@/hooks/useGlobalEvents", () => ({ useGlobalEvents: () => null }));

import HistoryPage from "./HistoryPage";

function renderPage(items: QueueItemContract[], path = "/activity/history") {
  feed.items = items;
  render(
    <FluentProvider theme={webLightTheme}>
      <ThemeProviderContext.Provider value={LIGHT_THEME}>
        <MemoryRouter initialEntries={[path]}>
          <QueryClientProvider client={new QueryClient()}>
            <HistoryPage />
          </QueryClientProvider>
        </MemoryRouter>
      </ThemeProviderContext.Provider>
    </FluentProvider>,
  );
}

afterEach(cleanup);

describe("HistoryPage", () => {
  it("retries a failed history row by its command id", () => {
    renderPage([failed]);
    fireEvent.click(screen.getByRole("button", { name: "Retry Liverpool Rain" }));
    expect(feed.retryItem).toHaveBeenCalledWith(42288, "history");
  });

  it("shows the cause and next step, with the raw error behind Details", async () => {
    renderPage([failed]);

    expect(screen.getByText("Import incomplete: 1 file(s) went missing before tagging")).toBeTruthy();
    expect(screen.getByText("Rescan this artist's folder, then retry.")).toBeTruthy();
    expect(screen.queryByText(RAW_ERROR)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(await screen.findByText(RAW_ERROR)).toBeTruthy();
  });

  it("says so when nothing has been downloaded", () => {
    renderPage([]);
    expect(screen.getByRole("heading", { level: 1, name: "History" })).toBeTruthy();
    expect(screen.getByText("Nothing has been downloaded yet")).toBeTruthy();
  });

  it("shows on its own tab what happened to the files, and filters it", async () => {
    const base = { title: null, previousPath: null, replacementPath: null, wasMissing: false, quality: null, date: "2026-12-01T10:00:00Z" };
    const items: FileHistoryItemContract[] = [
      { ...base, id: 3, event: "deleted", path: "/music/old.m4a", replacementPath: "/music/new.flac" },
      { ...base, id: 2, event: "renamed", path: "/music/b.flac", previousPath: "/music/a.flac" },
      { ...base, id: 1, event: "deleted", path: "/music/gone.flac", wasMissing: true },
    ];
    files.getFileHistory.mockResolvedValue({ items, hasMore: false });
    renderPage([]);
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));

    expect(await screen.findByText("By /music/new.flac")).toBeTruthy();
    expect(screen.getByText("Was /music/a.flac")).toBeTruthy();
    expect(screen.getAllByText("Replaced").length).toBeGreaterThan(0);
    expect(screen.getAllByText("No longer on disk").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Renamed" }));
    await vi.waitFor(() => expect(files.getFileHistory).toHaveBeenLastCalledWith(expect.objectContaining({ events: ["renamed"] })));
  });

  it("renders completedWithWarning messages with neutral secondary text instead of error red", () => {
    const warningMessage = "1 bonus track was unavailable on the provider";
    const completedWithWarning: QueueItemContract = {
      id: 42289,
      url: null,
      type: "album",
      provider: "tidal",
      providerId: "999",
      path: null,
      status: "completed",
      outcome: "completedWithWarning",
      warningMessage,
      progress: 100,
      error: null,
      created_at: "2026-11-21T18:00:00Z",
      updated_at: "2026-11-21T18:08:00Z",
      completed_at: "2026-11-21T18:08:00Z",
      title: "Doom Days",
      artist: "Bastille",
    };

    renderPage([completedWithWarning]);
    const warningEl = screen.getByText(warningMessage);
    const color = getComputedStyle(warningEl).color;
    expect(color).not.toBe(webLightTheme.colorPaletteRedForeground1);
    expect(color).toBe(webLightTheme.colorNeutralForeground2);
  });
});
