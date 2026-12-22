import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultStatusFilters } from "@/utils/statusFilters";

const mocks = vi.hoisted(() => ({
  breakpoint: "expanded",
  taskQueueStats: [] as Array<{ type: string; status: string; count: number }>,
  queueCuration: vi.fn(async () => ({})),
}));

vi.mock("@/hooks/useBreakpoint", async (original) => ({
  ...(await original<typeof import("@/hooks/useBreakpoint")>()),
  useBreakpoint: () => mocks.breakpoint,
}));
vi.mock("@/hooks/useStatusOverview", () => ({
  useStatusOverview: () => ({ taskQueueStats: mocks.taskQueueStats }),
}));
vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/services/api", () => ({ api: { queueCuration: mocks.queueCuration } }));

import { LibraryToolbar, type LibraryToolbarProps } from "./LibraryToolbar";

beforeEach(() => {
  mocks.breakpoint = "expanded";
  mocks.taskQueueStats = [];
});
afterEach(cleanup);

function CurrentPath() {
  return <output aria-label="path">{useLocation().pathname}</output>;
}

function renderToolbar(overrides: Partial<LibraryToolbarProps> = {}) {
  render(
    <MemoryRouter>
      <LibraryToolbar {...toolbarProps(overrides)} />
      <CurrentPath />
    </MemoryRouter>,
  );
}

function toolbarProps(overrides: Partial<LibraryToolbarProps> = {}): LibraryToolbarProps {
  return {
    selectedTab: "artists",
    onOpenImport: vi.fn(),
    isSelectionMode: false,
    onToggleSelectionMode: vi.fn(),
    sortBy: "name",
    sortDirection: "asc",
    onSortByChange: vi.fn(),
    onSortDirectionChange: vi.fn(),
    libraryFilter: "all",
    onLibraryFilterChange: vi.fn(),
    statusFilters: { ...defaultStatusFilters },
    onStatusFiltersChange: vi.fn(),
    showDownloadFilter: true,
    showLockFilter: true,
    canToggleView: true,
    viewMode: "grid",
    onViewModeChange: vi.fn(),
    ...overrides,
  };
}

describe("LibraryToolbar", () => {
  it("names the page after the open view", () => {
    renderToolbar({ selectedTab: "albums" });
    expect(screen.getByRole("heading", { level: 1, name: "Albums" })).toBeInTheDocument();
  });

  it("switches views from the title on a phone, where the nav pane is hidden", () => {
    mocks.breakpoint = "compact";
    renderToolbar();

    fireEvent.click(screen.getByRole("button", { name: "Artists" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Videos" }));
    expect(screen.getByLabelText("path")).toHaveTextContent("/videos");
  });

  it("starts a library task and blocks one that is already waiting", () => {
    mocks.taskQueueStats = [{ type: "RescanFolders", status: "queued", count: 1 }];
    renderToolbar();

    fireEvent.click(screen.getByRole("button", { name: "Library tasks", hidden: true }));
    expect(screen.getByRole("menuitem", { name: "Scan library files" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Curate library" }));
    expect(mocks.queueCuration).toHaveBeenCalledTimes(1);
  });

  it("puts selection, sorting, filtering, and view controls in the mobile actions menu", () => {
    renderToolbar();

    fireEvent.click(screen.getByRole("button", { name: "Library actions", hidden: true }));

    expect(screen.getByRole("menuitem", { name: "Select artists" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Sort" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Filters" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Switch to table view" })).toBeInTheDocument();
  });

  it("opens the sort menu with the current sort checked and no Fluent console warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onSortByChange = vi.fn();
    renderToolbar({ onSortByChange });

    fireEvent.click(screen.getByRole("button", { name: "Sort library", hidden: true }));
    expect(screen.getByRole("menuitemradio", { name: "Alphabetical" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Popularity" }));

    expect(onSortByChange).toHaveBeenCalledWith("popularity");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("tells which filter is chosen, and passes on a new choice", () => {
    const props = toolbarProps({
      selectedTab: "albums",
      libraryFilter: "spatial",
      onAlbumProviderFilterChange: vi.fn(),
      providerFilterOptions: [{ id: "tidal", name: "TIDAL" }],
      albumProviderFilter: "tidal",
    });
    mocks.breakpoint = "expanded";
    renderToolbar(props);
    // Spatial, TIDAL and Monitored.
    fireEvent.click(screen.getByLabelText("Filters (3)"));
    expect(screen.getByRole("menuitemradio", { name: "Spatial only" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "All types" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("menuitemcheckbox", { name: "Monitored" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Locked" }));
    expect(props.onStatusFiltersChange).toHaveBeenCalledWith({ ...props.statusFilters, onlyLocked: true });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "All providers" }));
    expect(props.onAlbumProviderFilterChange).toHaveBeenCalledWith(undefined);
  });
});
