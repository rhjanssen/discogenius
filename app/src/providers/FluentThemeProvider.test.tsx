import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FluentThemeProvider } from "./FluentThemeProvider";
import { useTheme } from "./themeContext";
import { themeColors } from "@/theme/theme";

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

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

it("remembers the chosen colour, and falls back to teal for one it does not know", () => {
  const Colour = () => {
    const { restingColors, setThemeColor } = useTheme();
    return <button onClick={() => setThemeColor("purple")}>{restingColors.topLeft}</button>;
  };
  const show = () => render(<FluentThemeProvider><Colour /></FluentThemeProvider>);

  localStorage.setItem("discogenius-theme-color", "constructor");
  const first = show();
  fireEvent.click(screen.getByText(themeColors.teal.resting.topLeft));
  expect(screen.getByText(themeColors.purple.resting.topLeft)).toBeInTheDocument();
  first.unmount();

  show();
  expect(screen.getByText(themeColors.purple.resting.topLeft)).toBeInTheDocument();
});
