import { cleanup, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Outlet } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/AppBootstrapGate", () => ({
  default: () => <Outlet />,
}));

vi.mock("@/components/Layout", () => ({
  default: () => <Outlet />,
}));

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

vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({
    stats: { downloading: 0, pending: 0, completed: 0, failed: 0 },
    isPaused: false,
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
    getStats: async () => ({
      artists: { total: 0, monitored: 0, downloaded: 0 },
      albums: { total: 0, monitored: 0, downloaded: 0 },
      tracks: { total: 0, monitored: 0, downloaded: 0 },
      videos: { total: 0, monitored: 0, downloaded: 0 },
    }),
  },
}));

vi.mock("@/pages/dashboard/QueueTab", () => ({
  default: () => <div data-testid="queue-tab-panel">Queue tab</div>,
}));

vi.mock("@/pages/dashboard/ActivityTab", () => ({
  default: () => <div data-testid="activity-tab-panel">Activity tab</div>,
}));

vi.mock("@/pages/dashboard/ManualImportTab", () => ({
  default: () => <div data-testid="manual-import-tab-panel">Manual import tab</div>,
}));

vi.mock("@/pages/NotFound", () => ({
  default: () => <div data-testid="not-found-page">Not found</div>,
}));

import { AppRoutes } from "./App";
import { navDestinations } from "@/components/navRoutes";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderRoute(initialPath: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter initialEntries={[initialPath]}>
          <AppRoutes />
        </MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
}

describe("AppRoutes", () => {
  it("opens the activity/history panel (not the queue) on /activity/history", async () => {
    renderRoute("/activity/history");

    expect(await screen.findByTestId("activity-tab-panel")).toBeTruthy();
    expect(screen.queryByTestId("queue-tab-panel")).toBeNull();
  });

  it("opens the queue panel on /activity/queue and redirects /dashboard to it", async () => {
    renderRoute("/activity/queue");
    expect(await screen.findByTestId("queue-tab-panel")).toBeTruthy();
    expect(screen.queryByTestId("activity-tab-panel")).toBeNull();

    cleanup();

    renderRoute("/dashboard");
    expect(await screen.findByTestId("queue-tab-panel")).toBeTruthy();
    expect(screen.queryByTestId("activity-tab-panel")).toBeNull();
  });

  it("does not expose duplicate /activity/tasks or placeholder /system/tasks routes", async () => {
    renderRoute("/activity/tasks");
    expect(await screen.findByTestId("not-found-page")).toBeTruthy();

    cleanup();

    renderRoute("/system/tasks");
    expect(await screen.findByTestId("not-found-page")).toBeTruthy();
  });

  it("serves no placeholder pages for unbuilt sections", async () => {
    for (const path of ["/wanted/missing", "/wanted/upgrades", "/discover", "/playlists"]) {
      renderRoute(path);
      expect(await screen.findByTestId("not-found-page"), path).toBeTruthy();
      cleanup();
    }
  });

  it("lands every nav destination on a real page", async () => {
    expect(navDestinations).toEqual(["/", "/unmapped", "/activity/queue", "/activity/history", "/settings", "/system/status"]);
    for (const path of ["/unmapped", "/activity/queue", "/activity/history"]) {
      renderRoute(path);
      await screen.findByTestId(/-tab-panel$/);
      expect(screen.queryByTestId("not-found-page"), path).toBeNull();
      cleanup();
    }
  });
});
