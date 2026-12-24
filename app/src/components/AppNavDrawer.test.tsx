import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppNavDrawer, AppNavRail, type NavBadgeCounts } from "./AppNavDrawer";
import { resolveActiveNav } from "./navRoutes";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function renderNav({
  initialPath = "/",
  type = "inline",
  open = true,
  badges = { queue: 0, unmapped: 0, health: "healthy" },
  onOpenChange = vi.fn(),
}: {
  initialPath?: string;
  type?: "inline" | "overlay";
  open?: boolean;
  badges?: NavBadgeCounts;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  return {
    onOpenChange,
    ...render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter initialEntries={[initialPath]}>
          <AppNavDrawer type={type} open={open} badges={badges} onOpenChange={onOpenChange} />
          <Routes>
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </FluentProvider>,
    ),
  };
}

function renderRail(initialPath: string, badges: NavBadgeCounts = { queue: 0, unmapped: 0, health: "healthy" }) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <MemoryRouter initialEntries={[initialPath]}>
        <AppNavRail badges={badges} />
        <Routes>
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </FluentProvider>,
  );
}

describe("AppNavDrawer", () => {
  it("shows every destination under its section without a collapsed level", () => {
    renderNav();

    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeTruthy();
    expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Discover", "Artists", "Albums", "Tracks", "Videos", "Missing", "Unmapped files", "Queue", "History", "Tasks", "Backups", "Status", "Settings",
    ]);
  });

  it("navigates to the clicked destination", () => {
    renderNav();
    for (const [label, path] of [
      ["Albums", "/albums"],
      ["Unmapped files", "/unmapped"],
      ["Queue", "/activity/queue"],
      ["Tasks", "/system/tasks"],
      ["Backups", "/system/backups"],
      ["Artists", "/"],
    ]) {
      fireEvent.click(screen.getByRole("link", { name: label }));
      expect(screen.getByTestId("current-path").textContent).toBe(path);
    }
  });

  it("shows the queue and unmapped counts and a health dot only when System needs attention", () => {
    renderNav({ initialPath: "/activity/queue", badges: { queue: 4, unmapped: 12, health: "degraded" } });

    expect(screen.getByLabelText("4 in queue").textContent).toBe("4");
    expect(screen.getByLabelText("12 unmapped").textContent).toBe("12");
    expect(screen.getByRole("img", { name: "System health: needs attention" })).toBeTruthy();

    cleanup();
    renderNav({ initialPath: "/", badges: { queue: 0, unmapped: 0, health: "healthy" } });
    expect(screen.queryByLabelText(/in queue|unmapped$/)).toBeNull();
    expect(screen.queryByRole("img", { name: /System health/ })).toBeNull();
  });

  it("closes the overlay drawer after selecting a destination", () => {
    const onOpenChange = vi.fn();
    renderNav({ initialPath: "/", type: "overlay", open: true, onOpenChange });

    fireEvent.click(screen.getByText("Settings"));
    expect(screen.getByTestId("current-path").textContent).toBe("/settings");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("highlights the list a detail page belongs to", () => {
    expect(resolveActiveNav("/artist/123")).toBe("/");
    expect(resolveActiveNav("/album/456")).toBe("/albums");
    expect(resolveActiveNav("/video/789")).toBe("/videos");
    expect(resolveActiveNav("/playlists/tidal/mix/1")).toBe("/discover");
    expect(resolveActiveNav("/activity/history")).toBe("/activity/history");
    expect(resolveActiveNav("/nowhere")).toBe("");
  });
});

describe("AppNavRail", () => {
  it("shows one labelled icon per destination and marks the current one", () => {
    renderRail("/album/456", { queue: 3, unmapped: 0, health: "unhealthy" });

    expect(screen.getByRole("link", { name: "Albums" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Queue, 3 in queue" }).getAttribute("aria-current")).toBe("false");
    expect(screen.getByRole("link", { name: "Status, System health: unhealthy" })).toBeTruthy();
    expect(screen.getAllByRole("link")).toHaveLength(13);
  });

  it("opens the clicked destination", () => {
    renderRail("/");
    fireEvent.click(screen.getByRole("link", { name: "History" }));
    expect(screen.getByTestId("current-path").textContent).toBe("/activity/history");
  });
});
