import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { FluentProvider, Toaster, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOASTER_ID } from "@/components/ui/toaster";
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

vi.mock("@/hooks/useActivityFeed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useActivityFeed")>();
  return {
    ...actual,
    useActivityFeed: () => ({
      activityItems: mockActivityItems,
      hasMoreActivity: false,
      isLoadingMoreActivity: false,
      loadMoreActivity: vi.fn(),
      ...mockFeed,
      activityRefreshErrorMessage: null,
      refetch: vi.fn(),
    }),
  };
});

vi.mock("@/hooks/useActivityInFlightFeed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useActivityInFlightFeed")>();
  return {
    ...actual,
    useActivityInFlightFeed: () => ({
      inFlightActivityItems: mockInFlightItems,
      hasNextPage: mockHasMoreInFlight,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
      hasData: mockInFlightAnswered,
    }),
  };
});

describe("CommandList retry eligibility", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let queryClient: QueryClient;

  const renderCommandList = (children?: ReactNode) => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <FluentProvider theme={webLightTheme}>
          <QueryClientProvider client={queryClient}>
            <Toaster toasterId={TOASTER_ID} />
            <MemoryRouter>
              <CommandList>{children}</CommandList>
            </MemoryRouter>
          </QueryClientProvider>
        </FluentProvider>,
      );
    });
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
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
    renderCommandList();
    expect(container!.querySelector("#active-commands")?.textContent).toContain(text);
  });

  it.each([
    ["loads", { isActivityInitialLoading: true, hasActivityRefreshError: false }],
    ["cannot be loaded", { isActivityInitialLoading: false, hasActivityRefreshError: true }],
  ])("keeps the tasks usable while the activity %s", (_name, feed) => {
    mockFeed = feed;
    renderCommandList(<button>Run now</button>);
    expect([...container!.querySelectorAll("button")].map((button) => button.textContent)).toContain("Run now");
  });

  it("shows the progress of a running task and why another one waits", () => {
    mockInFlightItems = [
      { id: 1, type: "RetagArtist", name: "Retag artist", description: "Retag", status: "started", progress: 40, startTime: 1, statusMessage: "Writing tags for Bastille" },
      { id: 2, type: "MoveArtist", name: "Move artist", description: "Move", status: "queued", progress: 0, startTime: 1, statusMessage: 'Waiting: "Retag artist" is running' },
    ];
    renderCommandList();
    const running = container!.querySelector('section[aria-label="Running"]');
    expect(running?.querySelector('[role="progressbar"][aria-valuenow]')?.getAttribute("aria-valuenow")).toBe("0.4");
    expect(running?.textContent).toContain("40%");
    expect(running?.textContent).toContain("Writing tags for Bastille");
    const waiting = container!.querySelector('section[aria-label="Waiting"]');
    expect(waiting?.textContent).toContain('Waiting: "Retag artist" is running');
    expect(waiting?.textContent).not.toContain("%");
    expect(waiting?.querySelector('[aria-valuenow]')).toBeNull();
  });

  it("shows an indeterminate progress bar without a fake 0% while a running task has no total yet", () => {
    mockInFlightItems = [
      { id: 1, type: "RefreshArtist", name: "Refresh artist", description: "Bastille", status: "started", progress: 0, startTime: 1 },
    ];
    renderCommandList();
    const running = container!.querySelector('section[aria-label="Running"]');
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

    renderCommandList();

    const retryButtons = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button[aria-label="Retry job"]'),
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
    renderCommandList();
    expect(container!.textContent).toContain("Check upgradesScanning the library for quality upgrades");
    expect(container!.textContent?.match(/rescan folders/gi)).toHaveLength(1);
  });

  it("cancels queued commands immediately via DELETE /api/v1/command/:id and invalidates activity and task queries", async () => {
    mockInFlightItems = [
      { id: 42, type: "MoveArtist", name: "Move artist", status: "queued", startTime: 1 },
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    renderCommandList();

    const cancelButton = container!.querySelector<HTMLButtonElement>('button[aria-label="Cancel Move artist"]');
    expect(cancelButton).not.toBeNull();
    fireEvent.click(cancelButton!);

    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [requestUrl, requestInit] = fetchSpy.mock.calls[0]!;
    expect(String(requestUrl)).toMatch(/\/api\/v1\/command\/42$/);
    expect(requestInit?.method).toBe("DELETE");
    await waitFor(() => {
      const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
      expect(invalidatedKeys).toContainEqual(["activityInFlightFeed"]);
      expect(invalidatedKeys).toContainEqual(["activityFeed"]);
      expect(invalidatedKeys).toContainEqual(["systemTasks"]);
    });
  });

  it("confirms before cancelling a running command via ConfirmDialog and sends DELETE only after confirmation", async () => {
    mockInFlightItems = [
      { id: 77, type: "RetagArtist", name: "Retag artist", status: "started", progress: 40, startTime: 1 },
    ];
    mockActivityItems = [
      { id: 99, type: "RefreshArtist", name: "Refresh artist", status: "completed", startTime: 1, endTime: 2 },
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    renderCommandList();

    expect(container!.querySelector('button[aria-label="Cancel Refresh artist"]')).toBeNull();
    const cancelButton = container!.querySelector<HTMLButtonElement>('button[aria-label="Cancel Retag artist"]');
    expect(cancelButton).not.toBeNull();

    fireEvent.click(cancelButton!);
    expect(fetchSpy).not.toHaveBeenCalled();
    const dismissDialog = await screen.findByRole("dialog", { hidden: true });
    expect(dismissDialog).toBeInTheDocument();

    fireEvent.click(within(dismissDialog).getByRole("button", { name: "Cancel", hidden: true }));
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(cancelButton!);
    const confirmDialog = await screen.findByRole("dialog", { hidden: true });
    expect(confirmDialog).toBeInTheDocument();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Cancel task", hidden: true }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [requestUrl, requestInit] = fetchSpy.mock.calls[0]!;
    expect(String(requestUrl)).toMatch(/\/api\/v1\/command\/77$/);
    expect(requestInit?.method).toBe("DELETE");
    await waitFor(() => {
      const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
      expect(invalidatedKeys).toContainEqual(["activityInFlightFeed"]);
      expect(invalidatedKeys).toContainEqual(["activityFeed"]);
      expect(invalidatedKeys).toContainEqual(["systemTasks"]);
    });
  });

  it("shows an error toast when cancelling a command fails", async () => {
    mockInFlightItems = [
      { id: 88, type: "MoveArtist", name: "Move artist", status: "queued", startTime: 1 },
    ];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ detail: "Worker busy" }), { status: 503, headers: { "Content-Type": "application/json" } }),
    );

    renderCommandList();

    fireEvent.click(container!.querySelector<HTMLButtonElement>('button[aria-label="Cancel Move artist"]')!);
    expect(await screen.findByText("Failed to cancel task")).toBeInTheDocument();
    expect(await screen.findByText("Worker busy")).toBeInTheDocument();
  });
});
