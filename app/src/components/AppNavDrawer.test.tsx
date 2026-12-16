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
  it("lists only destinations whose page exists", () => {
    renderNav({ initialPath: "/" });

    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeTruthy();
    for (const label of ["Library", "Activity", "Settings", "System"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    for (const label of ["Wanted", "Discover", "Playlists", "Dashboard"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
  });

  it("navigates to top-level and sub-item routes when clicked", () => {
    renderNav({ initialPath: "/", badges: { queue: 4, unmapped: 0, health: "healthy" } });

    fireEvent.click(screen.getByText("Unmapped Files"));
    expect(screen.getByTestId("current-path").textContent).toBe("/unmapped");

    fireEvent.click(screen.getByText("Settings"));
    expect(screen.getByTestId("current-path").textContent).toBe("/settings");

    fireEvent.click(screen.getByText("Activity"));
    fireEvent.click(screen.getByText("Queue"));
    expect(screen.getByTestId("current-path").textContent).toBe("/activity/queue");

    fireEvent.click(screen.getByText("History"));
    expect(screen.getByTestId("current-path").textContent).toBe("/activity/history");

    fireEvent.click(screen.getByText("System"));
    fireEvent.click(screen.getByText("Status"));
    expect(screen.getByTestId("current-path").textContent).toBe("/system/status");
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
    expect(resolveActiveNav("/activity/history")).toEqual({
      selectedValue: "/activity/history",
      selectedCategoryValue: "activity",
    });
    expect(resolveActiveNav("/settings")).toEqual({ selectedValue: "/settings" });
    expect(resolveActiveNav("/system/status")).toEqual({
      selectedValue: "/system/status",
      selectedCategoryValue: "system",
    });
  });
});

describe("AppNavRail", () => {
  it("shows one labelled icon per section and keeps the section selected on detail pages", () => {
    renderRail("/album/456", { queue: 3, unmapped: 0, health: "unhealthy" });

    const library = screen.getByRole("link", { name: "Library" });
    expect(library.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Activity, 3 in queue" }).getAttribute("aria-current")).toBe("false");
    expect(screen.getByRole("link", { name: "System, System health: unhealthy" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
  });

  it("opens the first page of a section", () => {
    renderRail("/");

    fireEvent.click(screen.getByRole("link", { name: "Activity" }));
    expect(screen.getByTestId("current-path").textContent).toBe("/activity/queue");

    fireEvent.click(screen.getByRole("link", { name: "System" }));
    expect(screen.getByTestId("current-path").textContent).toBe("/system/status");
  });
});
