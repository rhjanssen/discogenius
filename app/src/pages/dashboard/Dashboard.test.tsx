import { cleanup, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/providers/UltraBlurContext", () => ({
  useUltraBlurContext: () => ({
    setArtwork: vi.fn(),
    colors: { topLeft: "#000000", topRight: "#000000", bottomLeft: "#000000", bottomRight: "#000000" },
    isDarkMode: false,
  }),
}));

vi.mock("@/providers/themeContext", () => ({
  useTheme: () => ({
    setBrandKeyColor: vi.fn(),
    isDarkMode: false,
  }),
}));

const queueStatus = vi.hoisted(() => ({ downloadsDisabled: false }));

vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({
    stats: { downloading: 0, pending: 0, completed: 0, failed: 0 },
    isPaused: false,
    downloadsDisabled: queueStatus.downloadsDisabled,
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
  }),
}));

vi.mock("@/hooks/useStatusOverview", () => ({
  useStatusOverview: () => ({
    taskQueueStats: [],
    hasStatusRefreshError: false,
    hasStatusData: true,
    activitySummary: { total: 0 },
    queueDetails: { items: [], total: 0 },
    statusOverviewUpdatedAt: 0,
    isRefetchingStatusOverview: false,
    refreshStatusOverview: vi.fn(),
  }),
}));

vi.mock("@/hooks/useSystemTasks", () => ({
  useSystemTasks: () => ({
    runnableTasks: [],
    isRunningTaskId: null,
    runTask: vi.fn(),
  }),
}));

vi.mock("@/hooks/useProviderConnection", () => ({
  useProviderConnection: () => ({
    canAccessShell: true,
    remoteCatalogAvailable: true,
    isSessionExpired: false,
  }),
}));

vi.mock("@/hooks/useToast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/hooks/useDebouncedQueryInvalidation", () => ({
  useDebouncedQueryInvalidation: () => vi.fn(),
}));

vi.mock("@/services/api", () => ({
  api: {
    getLibraryStats: vi.fn().mockResolvedValue({
      artists: { total: 0, monitored: 0 },
      albums: { total: 0, monitored: 0, downloaded: 0 },
      tracks: { total: 0, downloaded: 0 },
      videos: { total: 0, monitored: 0, downloaded: 0 },
    }),
  },
}));

vi.mock("./QueueTab", () => ({
  default: () => <div data-testid="queue-tab-panel">Queue tab</div>,
}));

vi.mock("./ActivityTab", () => ({
  default: () => <div data-testid="activity-tab-panel">Activity tab</div>,
}));

vi.mock("./ManualImportTab", () => ({
  default: () => <div data-testid="manual-import-tab-panel">Manual import tab</div>,
}));

import Dashboard from "./Dashboard";

afterEach(() => {
  queueStatus.downloadsDisabled = false;
  cleanup();
  vi.restoreAllMocks();
});

describe("Dashboard", () => {
  it("does not render LibraryMaintenancePanel or its four maintenance actions", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <FluentProvider theme={webLightTheme}>
          <MemoryRouter initialEntries={["/activity/queue"]}>
            <Dashboard tab="queue" />
          </MemoryRouter>
        </FluentProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("queue-tab-panel")).toBeTruthy();
    expect(screen.queryByText(/library maintenance/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /rename library/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /retag library/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /delete unmapped/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /delete orphan/i })).toBeNull();
  });

  it("opens directly on the tab requested by initialTab", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <FluentProvider theme={webLightTheme}>
          <MemoryRouter initialEntries={["/unmapped"]}>
            <Dashboard tab="manualImport" />
          </MemoryRouter>
        </FluentProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("manual-import-tab-panel")).toBeTruthy();
  });

  function renderDashboard(tab: "queue" | "activity" | "manualImport", path: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <FluentProvider theme={webLightTheme}>
          <MemoryRouter initialEntries={[path]}>
            <Dashboard tab={tab} />
          </MemoryRouter>
        </FluentProvider>
      </QueryClientProvider>,
    );
  }

  it("names the page after the nav entry and the tabs after the nav leaves", () => {
    renderDashboard("activity", "/activity/history");
    expect(screen.getByRole("heading", { level: 1, name: "Activity" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "History", selected: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Unmapped Files" })).toBeTruthy();
    cleanup();

    renderDashboard("manualImport", "/unmapped");
    expect(screen.getByRole("heading", { level: 1, name: "Unmapped Files" })).toBeTruthy();
  });

  it("disables Pause downloads with the reason when this server never downloads", () => {
    queueStatus.downloadsDisabled = true;
    renderDashboard("queue", "/activity/queue");

    const pause = screen.getByRole("button", { name: "Pause downloads" });
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Downloads are disabled")).toBeTruthy();
    expect(screen.getByText(/DISCOGENIUS_DISABLE_DOWNLOADS=1/)).toBeTruthy();
  });
});
