import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchResultItem, SearchResults } from "@/hooks/useSearch";
import type { UltraBlurColors } from "@/ultrablur/colors";
import GlobalSearch from "./GlobalSearch";

const EMPTY_RESULTS: SearchResults = {
  artists: [],
  albums: [],
  tracks: [],
  videos: [],
};

let currentSearchResults: SearchResults = EMPTY_RESULTS;
const mockSearch = vi.fn();

vi.mock("@/hooks/useSearch", () => ({
  useSearch: () => ({
    searchResults: currentSearchResults,
    isSearching: false,
    failedLegs: [],
    search: mockSearch,
    addItem: vi.fn(),
    removeItem: vi.fn(),
  }),
}));
let artworkColors: UltraBlurColors | null = null;
vi.mock("@/providers/UltraBlurContext", () => ({ useUltraBlurContext: () => ({ colors: artworkColors }) }));
vi.mock("@/providers/themeContext", () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useAlbumDownload", () => ({
  useAlbumDownload: () => ({ downloadingAlbums: new Set<string>(), downloadAlbum: vi.fn() }),
}));
vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({ addToQueue: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  currentSearchResults = EMPTY_RESULTS;
  mockSearch.mockReset();
});

function renderGlobalSearch(initialQuery = "") {
  return render(
    <FluentProvider theme={webLightTheme}>
      <MemoryRouter>
        <GlobalSearch initialQuery={initialQuery} />
      </MemoryRouter>
    </FluentProvider>,
  );
}

describe("GlobalSearch accessibility", () => {
  it("exposes an id, name, associated label, and aria-keyshortcuts on the combobox input", () => {
    renderGlobalSearch();

    const input = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" }) as HTMLInputElement;
    expect(input.id).not.toBe("");
    expect(input.name).toBe("global-search");
    expect(input.getAttribute("aria-keyshortcuts")).toBe("/ Control+k");
    const label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
    expect(label).not.toBeNull();
    expect(label?.textContent).toBe("Search artists, albums, tracks, or videos");
  });
});

it("underlines the active search box in the colours of the artwork, or else of the logo", () => {
  const underlineColours = () => {
    const { unmount } = renderGlobalSearch();
    const box = screen.getByRole("combobox").closest<HTMLElement>(".fui-SearchBox")!;
    const colours: string[] = box.style.getPropertyValue("--dg-search-underline-gradient").match(/#[0-9a-f]{6}/gi) ?? [];
    unmount();
    return colours;
  };
  const logo = underlineColours();
  expect(new Set(logo).size).toBe(4);

  artworkColors = { topLeft: "#401010", topRight: "#104010", bottomLeft: "#101040", bottomRight: "#404010", accent: null };
  try {
    const cover = underlineColours();
    expect(cover).toHaveLength(4);
    expect(cover.filter((colour) => logo.includes(colour))).toEqual([]);
  } finally {
    artworkColors = null;
  }
});

describe("GlobalSearch keyboard shortcuts", () => {
  it("focuses the search input and prevents default on '/' when focus is not in an editable target", () => {
    renderGlobalSearch();
    const input = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" });
    expect(document.activeElement).not.toBe(input);

    const event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("focuses the search input and prevents default on Ctrl+K and Meta+K", () => {
    renderGlobalSearch();
    const input = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" });

    const ctrlK = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
    fireEvent(window, ctrlK);
    expect(ctrlK.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    act(() => {
      (input as HTMLInputElement).blur();
    });
    expect(document.activeElement).not.toBe(input);

    const metaK = new KeyboardEvent("keydown", { key: "K", metaKey: true, bubbles: true, cancelable: true });
    fireEvent(window, metaK);
    expect(metaK.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("does not hijack '/' when typing inside an input, textarea, select, or contentEditable element", () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter>
          <GlobalSearch />
          <input aria-label="Other input" />
          <textarea aria-label="Other textarea" />
          <select aria-label="Other select">
            <option value="a">A</option>
          </select>
          <div role="textbox" aria-label="Editable region" contentEditable suppressContentEditableWarning tabIndex={0} />
        </MemoryRouter>
      </FluentProvider>,
    );

    const searchInput = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" });
    const editableTargets = [
      screen.getByLabelText("Other input"),
      screen.getByLabelText("Other textarea"),
      screen.getByLabelText("Other select"),
      screen.getByLabelText("Editable region"),
    ];

    for (const target of editableTargets) {
      act(() => {
        target.focus();
      });
      const event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
      fireEvent(target, event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(target);
      expect(document.activeElement).not.toBe(searchInput);
    }
  });

  it("does not trigger '/' shortcut when modifier keys are held", () => {
    renderGlobalSearch();
    const input = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" });

    for (const mods of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      const event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true, ...mods });
      fireEvent(window, event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).not.toBe(input);
    }
  });

  it("closes the open results dialog when pressing Escape in the search input and keeps arrow/Escape navigation in results intact", () => {
    const artist: SearchResultItem = {
      id: "artist-bastille",
      providerId: "artist-bastille",
      name: "Bastille",
      imageUrl: null,
      type: "artist",
      subtitle: "Artist",
    };
    currentSearchResults = {
      topResult: artist,
      artists: [artist],
      albums: [],
      tracks: [],
      videos: [],
    };

    renderGlobalSearch("Bastille");
    const input = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" });

    fireEvent.focus(input);
    expect(screen.getByRole("dialog", { name: "Search results" })).toBeTruthy();
    expect(input.getAttribute("aria-expanded")).toBe("true");

    // ArrowDown moves focus to the first result; Escape in results returns focus to the input.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const resultButton = screen.getByRole("button", { name: "Select artist Bastille" });
    expect(document.activeElement).toBe(resultButton);

    fireEvent.keyDown(resultButton, { key: "Escape" });
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("dialog", { name: "Search results" })).toBeTruthy();

    // Pressing Escape in the search input closes the results dialog.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Search results" })).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });
});
