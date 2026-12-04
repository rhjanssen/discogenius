import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppNavDrawer } from "./AppNavDrawer";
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
  open = true,
  isDesktop = true,
  queueCount = 0,
  onOpenChange = vi.fn(),
}: {
  initialPath?: string;
  open?: boolean;
  isDesktop?: boolean;
  queueCount?: number;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  return {
    onOpenChange,
    ...render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter initialEntries={[initialPath]}>
          <AppNavDrawer
            open={open}
            isDesktop={isDesktop}
            queueCount={queueCount}
            onOpenChange={onOpenChange}
          />
          <Routes>
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </FluentProvider>,
    ),
  };
}

describe("AppNavDrawer", () => {
  it("renders the Lidarr-style Fluent NavDrawer IA without a Dashboard nav item", () => {
    renderNav({ initialPath: "/", queueCount: 3 });

    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeTruthy();
    expect(screen.getByText("Library")).toBeTruthy();
    expect(screen.getByText("Wanted")).toBeTruthy();
    expect(screen.getByText("Activity")).toBeTruthy();
    expect(screen.getByText("Discover")).toBeTruthy();
    expect(screen.getByText("Playlists")).toBeTruthy();
    expect(screen.getByText("Settings")).toBeTruthy();
    expect(screen.getByText("System")).toBeTruthy();
    expect(screen.queryByText("Dashboard")).toBeNull();
  });

  it("navigates to top-level and sub-item routes when clicked", () => {
    renderNav({ initialPath: "/", queueCount: 4 });

    fireEvent.click(screen.getByText("Unmapped Files"));
    expect(screen.getByTestId("current-path").textContent).toBe("/unmapped");

    fireEvent.click(screen.getByText("Discover"));
    expect(screen.getByTestId("current-path").textContent).toBe("/discover");

    fireEvent.click(screen.getByText("Playlists"));
    expect(screen.getByTestId("current-path").textContent).toBe("/playlists");

    fireEvent.click(screen.getByText("Settings"));
    expect(screen.getByTestId("current-path").textContent).toBe("/settings");

    fireEvent.click(screen.getByText("Activity"));
    fireEvent.click(screen.getByText("Queue"));
    expect(screen.getByTestId("current-path").textContent).toBe("/activity/queue");
    expect(screen.getByText("4")).toBeTruthy();

    fireEvent.click(screen.getByText("History"));
    expect(screen.getByTestId("current-path").textContent).toBe("/activity/history");
    expect(screen.queryByText("Tasks")).toBeNull();

    fireEvent.click(screen.getByText("System"));
    fireEvent.click(screen.getByText("Status"));
    expect(screen.getByTestId("current-path").textContent).toBe("/system/status");
    expect(screen.queryByText("Scheduled Tasks")).toBeNull();
  });

  it("closes the overlay drawer after selecting a destination on mobile", () => {
    const onOpenChange = vi.fn();
    renderNav({ initialPath: "/", isDesktop: false, open: true, onOpenChange });

    fireEvent.click(screen.getByText("Discover"));
    expect(screen.getByTestId("current-path").textContent).toBe("/discover");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("maps library, detail, and redirected routes to the right active nav item", () => {
    expect(resolveActiveNav("/")).toEqual({ selectedValue: "/", selectedCategoryValue: "library" });
    expect(resolveActiveNav("/library")).toEqual({ selectedValue: "/", selectedCategoryValue: "library" });
    expect(resolveActiveNav("/artist/123")).toEqual({ selectedValue: "/", selectedCategoryValue: "library" });
    expect(resolveActiveNav("/album/456")).toEqual({ selectedValue: "/", selectedCategoryValue: "library" });
    expect(resolveActiveNav("/video/789")).toEqual({ selectedValue: "/", selectedCategoryValue: "library" });
    expect(resolveActiveNav("/unmapped")).toEqual({ selectedValue: "/unmapped", selectedCategoryValue: "library" });
    expect(resolveActiveNav("/dashboard")).toEqual({
      selectedValue: "/activity/queue",
      selectedCategoryValue: "activity",
    });
    expect(resolveActiveNav("/wanted/missing")).toEqual({
      selectedValue: "/wanted/missing",
      selectedCategoryValue: "wanted",
    });
    expect(resolveActiveNav("/wanted/upgrades")).toEqual({
      selectedValue: "/wanted/upgrades",
      selectedCategoryValue: "wanted",
    });
    expect(resolveActiveNav("/activity/history")).toEqual({
      selectedValue: "/activity/history",
      selectedCategoryValue: "activity",
    });
    expect(resolveActiveNav("/discover")).toEqual({ selectedValue: "/discover" });
    expect(resolveActiveNav("/playlists")).toEqual({ selectedValue: "/playlists" });
    expect(resolveActiveNav("/settings")).toEqual({ selectedValue: "/settings" });
    expect(resolveActiveNav("/system/status")).toEqual({
      selectedValue: "/system/status",
      selectedCategoryValue: "system",
    });
  });
});
