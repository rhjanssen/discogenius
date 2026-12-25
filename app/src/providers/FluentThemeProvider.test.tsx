import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FluentThemeProvider } from "./FluentThemeProvider";
import { useTheme } from "./themeContext";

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

it("remembers the choices of this device, and uses the default for one it does not know", () => {
  const Choices = () => {
    const { accentColor, setAccentColor, artworkColors, setArtworkColors } = useTheme();
    return <button onClick={() => { setAccentColor("purple"); setArtworkColors("off"); }}>{`${accentColor} ${artworkColors}`}</button>;
  };
  const show = () => render(<FluentThemeProvider><Choices /></FluentThemeProvider>);

  localStorage.setItem("discogenius-accent-color", "constructor");
  localStorage.setItem("discogenius-artwork-colors", "pages");
  const first = show();
  fireEvent.click(screen.getByText("orange both"));
  expect(screen.getByText("purple off")).toBeInTheDocument();
  first.unmount();

  show();
  expect(screen.getByText("purple off")).toBeInTheDocument();
});
