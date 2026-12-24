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

vi.mock("@/pages/Library", () => ({
  default: ({ tab }: { tab: string }) => <div data-testid="page">library {tab}</div>,
}));
vi.mock("@/pages/activity/QueuePage", () => ({ default: () => <div data-testid="page">queue</div> }));
vi.mock("@/pages/activity/HistoryPage", () => ({ default: () => <div data-testid="page">history</div> }));
vi.mock("@/pages/DiscoverPage", () => ({ default: () => <div data-testid="page">discover</div> }));
vi.mock("@/pages/PlaylistsPage", () => ({ default: () => <div data-testid="page">playlists</div> }));
vi.mock("@/pages/MissingPage", () => ({ default: () => <div data-testid="page">missing</div> }));
vi.mock("@/pages/activity/UnmappedFilesPage", () => ({ default: () => <div data-testid="page">unmapped</div> }));
vi.mock("@/pages/BackupsPage", () => ({ default: () => <div data-testid="page">backups</div> }));
vi.mock("@/pages/TasksPage", () => ({ default: () => <div data-testid="page">tasks</div> }));
vi.mock("@/pages/StatusPage", () => ({ default: () => <div data-testid="page">status</div> }));
vi.mock("@/pages/SettingsPage", () => ({ default: () => <div data-testid="page">settings</div> }));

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

async function pageAt(path: string): Promise<string | null> {
  renderRoute(path);
  const page = await screen.findByTestId("page");
  cleanup();
  return page.textContent;
}

describe("AppRoutes", () => {
  it("opens the page of every nav destination", async () => {
    const pages: Record<string, string> = {
      "/": "library artists",
      "/albums": "library albums",
      "/tracks": "library tracks",
      "/videos": "library videos",
      "/discover": "discover",
      "/playlists": "playlists",
      "/wanted/missing": "missing",
      "/unmapped": "unmapped",
      "/activity/queue": "queue",
      "/activity/history": "history",
      "/system/tasks": "tasks",
      "/system/backups": "backups",
      "/system/status": "status",
      "/settings": "settings",
    };
    expect([...navDestinations].sort()).toEqual(Object.keys(pages).sort());
    for (const [path, page] of Object.entries(pages)) {
      expect(await pageAt(path), path).toBe(page);
    }
  });

  it("keeps old bookmarks working", async () => {
    expect(await pageAt("/library")).toBe("library artists");
    expect(await pageAt("/dashboard")).toBe("queue");
  });

  it("serves no placeholder pages for unbuilt sections", async () => {
    for (const path of ["/wanted/upgrades"]) {
      renderRoute(path);
      expect(await screen.findByTestId("not-found-page"), path).toBeTruthy();
      cleanup();
    }
  });
});
