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
  ProviderAuthNotice: () => null,
}));

vi.mock("@/ultrablur/UltraBlurBackground", () => ({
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
    isDarkMode: false,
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

import Layout from "./Layout";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Layout shell", () => {
  it("keeps UltraBlurBackground and renders the Fluent NavDrawer IA with Library as home", () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<h1>Library Home</h1>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </FluentProvider>,
    );

    expect(screen.getByTestId("ultrablur-background")).toBeTruthy();
    expect(screen.getByTestId("global-search")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Library Home" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /dashboard/i })).toBeNull();

    const toggle = screen.getByRole("button", { name: "Toggle navigation" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});
