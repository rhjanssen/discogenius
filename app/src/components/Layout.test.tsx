import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./GlobalSearch", () => ({
  default: () => <div data-testid="global-search">Search</div>,
}));

vi.mock("./ScrollRestoration", () => ({
  default: () => null,
}));

vi.mock("@/components/ProviderAuthNotice", () => ({
  ProviderAuthNotice: () => <div>Reconnect a service</div>,
}));

vi.mock("@/ultrablur/UltraBlurBackground", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ultrablur/UltraBlurBackground")>()),
  UltraBlurBackground: () => <div data-testid="ultrablur-background" />,
}));

vi.mock("@/providers/UltraBlurContext", () => ({
  useUltraBlurContext: () => ({
    colors: {
      topLeft: "#112233",
      topRight: "#223344",
      bottomLeft: "#334455",
      bottomRight: "#445566",
    },
  }),
}));

vi.mock("@/providers/themeContext", () => ({
  useTheme: () => ({
    isDarkMode: false,
  }),
}));

vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({
    stats: { downloading: 1, pending: 2, completed: 0, failed: 0 },
  }),
}));

vi.mock("@/hooks/useNavBadges", () => ({
  useNavBadges: () => ({ unmappedFiles: 5, health: "healthy" }),
}));

let breakpoint: "compact" | "medium" | "expanded" = "expanded";
vi.mock("@/hooks/useBreakpoint", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useBreakpoint")>()),
  useBreakpoint: () => breakpoint,
}));

import Layout from "./Layout";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderLayout(path = "/") {
  return render(
    <FluentProvider theme={webLightTheme}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="*" element={<h1>Library Home</h1>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </FluentProvider>,
  );
}

describe("Layout shell", () => {
  afterEach(() => {
    breakpoint = "expanded";
    window.history.replaceState(null, "");
  });

  it("owns the single UltraBlurBackground and renders the inline pane at expanded width", () => {
    renderLayout();

    expect(screen.getAllByTestId("ultrablur-background")).toHaveLength(1);
    expect(screen.getByTestId("global-search")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeTruthy();
    expect(screen.getByText("Unmapped files")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Library Home" })).toBeTruthy();
  });

  it("collapses the expanded pane to the compact rail", () => {
    renderLayout();

    const toggle = screen.getByRole("button", { name: "Toggle navigation" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Library")).toBeNull();
    expect(screen.getByRole("link", { name: "Unmapped files, 5 unmapped" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Queue, 3 in queue" })).toBeTruthy();
  });

  it("shows the rail and the search box at medium width", () => {
    breakpoint = "medium";
    renderLayout();

    expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
    expect(screen.getByTestId("global-search")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Toggle navigation" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("collapses search to an icon at compact width and hides the rail", () => {
    breakpoint = "compact";
    renderLayout();

    expect(screen.queryByRole("navigation", { name: "Primary navigation" })).toBeNull();
    expect(screen.queryByTestId("global-search")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByTestId("global-search")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close search" }));
    expect(screen.queryByTestId("global-search")).toBeNull();
  });

  it("keeps Back in its place, and enables it once there is in-app history", () => {
    renderLayout("/album/1");
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();

    cleanup();
    window.history.replaceState({ idx: 2 }, "");
    renderLayout("/album/1");
    expect(screen.getByRole("button", { name: "Back" })).toBeEnabled();
  });

  it("asks to reconnect on every page but the one where you do that", () => {
    const { unmount } = renderLayout("/settings");
    expect(screen.getByText("Reconnect a service")).toBeInTheDocument();
    unmount();
    renderLayout("/auth");
    expect(screen.queryByText("Reconnect a service")).toBeNull();
  });
});
