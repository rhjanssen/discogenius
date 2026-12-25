import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommandList from "@/pages/activity/CommandList";

const mockRetryItem = vi.fn();
let mockActivityItems: any[] = [];
let mockHasMoreInFlight = false;
let mockInFlightItems: any[] = [];
let mockInFlightAnswered = true;
let mockFeed = { isActivityInitialLoading: false, hasActivityRefreshError: false };

vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({
    retryItem: mockRetryItem,
  }),
}));

vi.mock("@/hooks/useActivityFeed", () => ({
  useActivityFeed: () => ({
    activityItems: mockActivityItems,
    hasMoreActivity: false,
    isLoadingMoreActivity: false,
    loadMoreActivity: vi.fn(),
    ...mockFeed,
    activityRefreshErrorMessage: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useActivityInFlightFeed", () => ({
  useActivityInFlightFeed: () => ({
    inFlightActivityItems: mockInFlightItems,
    hasNextPage: mockHasMoreInFlight,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    hasData: mockInFlightAnswered,
  }),
}));

describe("CommandList retry eligibility", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockRetryItem.mockReset();
    mockActivityItems = [];
    mockInFlightItems = [];
    mockHasMoreInFlight = false;
    mockInFlightAnswered = true;
    mockFeed = { isActivityInitialLoading: false, hasActivityRefreshError: false };
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  it.each([[false, "Loading…"], [true, "Nothing is running."]])("says nothing runs only once that is known (%s)", (answered, text) => {
    mockInFlightAnswered = answered;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <FluentProvider theme={webLightTheme}>
          <MemoryRouter><CommandList /></MemoryRouter>
        </FluentProvider>,
      );
    });
    expect(container.querySelector("#active-commands")?.textContent).toContain(text);
  });

  it.each([
    ["loads", { isActivityInitialLoading: true, hasActivityRefreshError: false }],
    ["cannot be loaded", { isActivityInitialLoading: false, hasActivityRefreshError: true }],
  ])("keeps the tasks usable while the activity %s", (_name, feed) => {
    mockFeed = feed;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <FluentProvider theme={webLightTheme}>
          <MemoryRouter><CommandList><button>Run now</button></CommandList></MemoryRouter>
        </FluentProvider>,
      );
    });
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toContain("Run now");
  });

  it("shows the progress of a running task and why another one waits", () => {
    mockInFlightItems = [
      { id: 1, type: "RetagArtist", name: "Retag artist", description: "Retag", status: "started", progress: 40, startTime: 1, statusMessage: "Writing tags for Bastille" },
      { id: 2, type: "MoveArtist", name: "Move artist", description: "Move", status: "queued", progress: 0, startTime: 1, statusMessage: 'Waiting: "Retag artist" is running' },
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<FluentProvider theme={webLightTheme}><MemoryRouter><CommandList /></MemoryRouter></FluentProvider>);
    });
    const running = container.querySelector('section[aria-label="Running"]');
    expect(running?.querySelector('[role="progressbar"][aria-valuenow]')?.getAttribute("aria-valuenow")).toBe("0.4");
    expect(running?.textContent).toContain("40%");
    expect(running?.textContent).toContain("Writing tags for Bastille");
    const waiting = container.querySelector('section[aria-label="Waiting"]');
    expect(waiting?.textContent).toContain('Waiting: "Retag artist" is running');
    expect(waiting?.textContent).not.toContain("%");
    expect(waiting?.querySelector('[aria-valuenow]')).toBeNull();
  });

  it("shows an indeterminate progress bar without a fake 0% while a running task has no total yet", () => {
    mockInFlightItems = [
      { id: 1, type: "RefreshArtist", name: "Refresh artist", description: "Bastille", status: "started", progress: 0, startTime: 1 },
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<FluentProvider theme={webLightTheme}><MemoryRouter><CommandList /></MemoryRouter></FluentProvider>);
    });
    const running = container.querySelector('section[aria-label="Running"]');
    const bar = running?.querySelector('[role="progressbar"]');
    expect(bar).not.toBeNull();
    expect(bar?.hasAttribute("aria-valuenow")).toBe(false);
    expect(running?.textContent).not.toContain("0%");
  });

  it("shows Retry for failed DownloadAlbum even when >100 in-flight commands exist, and hides Retry for DownloadMissing", () => {
    mockHasMoreInFlight = true;
    mockActivityItems = [
      {
        id: 101,
        type: "DownloadAlbum",
        name: "Download album",
        status: "failed",
        error: "Provider timed out",
        description: "Bad Blood by Bastille",
        startTime: Date.now() - 10_000,
        endTime: Date.now() - 5_000,
        payload: { providerId: "alb-1", type: "album" },
      },
      {
        id: 102,
        type: "DownloadMissing",
        name: "Download missing",
        status: "failed",
        error: "Batch interrupted",
        description: "Download missing",
        startTime: Date.now() - 8_000,
        endTime: Date.now() - 4_000,
        payload: {},
      },
    ];

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <FluentProvider theme={webLightTheme}>
          <MemoryRouter>
            <CommandList />
          </MemoryRouter>
        </FluentProvider>,
      );
    });

    const retryButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Retry job"]'),
    );
    expect(retryButtons).toHaveLength(1);
    act(() => {
      retryButtons[0]!.click();
    });
    expect(mockRetryItem).toHaveBeenCalledWith(101, "history");
  });

  it("describes a waiting task in a whole sentence, and not twice", () => {
    mockInFlightItems = [
      { id: 1, type: "CheckUpgrades", name: "Check upgrades", status: "queued", description: "Scanning the library for quality upgrades" },
      { id: 2, type: "RescanFolders", name: "Rescan folders", status: "queued", description: "Rescan folders" },
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <FluentProvider theme={webLightTheme}><MemoryRouter><CommandList /></MemoryRouter></FluentProvider>,
      );
    });
    expect(container.textContent).toContain("Check upgradesScanning the library for quality upgrades");
    expect(container.textContent?.match(/rescan folders/gi)).toHaveLength(1);
  });
});
