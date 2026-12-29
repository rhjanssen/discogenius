import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import GlobalSearch from "./GlobalSearch";

vi.mock("@/hooks/useSearch", () => ({
  useSearch: () => ({
    searchResults: { topResult: null, artists: [], albums: [], tracks: [], videos: [] },
    isSearching: false,
    failedLegs: [],
    search: vi.fn(),
    addItem: vi.fn(),
    removeItem: vi.fn(),
  }),
}));
vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useAlbumDownload", () => ({
  useAlbumDownload: () => ({ downloadingAlbums: new Set<string>(), downloadAlbum: vi.fn() }),
}));
vi.mock("@/hooks/useQueueStatus", () => ({
  useQueueStatus: () => ({ addToQueue: vi.fn() }),
}));

afterEach(cleanup);

describe("GlobalSearch accessibility", () => {
  it("exposes an id, name, and associated label on the combobox input", () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter>
          <GlobalSearch />
        </MemoryRouter>
      </FluentProvider>,
    );

    const input = screen.getByRole("combobox", { name: "Search artists, albums, tracks, or videos" }) as HTMLInputElement;
    expect(input.id).not.toBe("");
    expect(input.name).toBe("global-search");
    const label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
    expect(label).not.toBeNull();
    expect(label?.textContent).toBe("Search artists, albums, tracks, or videos");
  });
});
