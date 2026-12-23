import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FluentThemeProvider } from "./FluentThemeProvider";
import { useTheme } from "./themeContext";

afterEach(() => { vi.unstubAllGlobals(); });

const Mode = () => <p>{useTheme().isDarkMode ? "dark" : "light"}</p>;

it("follows the system theme while the app is open", () => {
  let dark = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query.includes("prefers-color-scheme: dark") && dark; },
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  }));
  render(<FluentThemeProvider><Mode /></FluentThemeProvider>);
  expect(screen.getByText("light")).toBeInTheDocument();

  dark = true;
  act(() => listeners.forEach((listener) => listener()));
  expect(screen.getByText("dark")).toBeInTheDocument();
  expect(document.documentElement).toHaveClass("dark");
});
