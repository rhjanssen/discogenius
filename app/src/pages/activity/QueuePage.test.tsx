import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { MemoryRouter } from "react-router-dom";
import type { QueueItemContract } from "@contracts/status";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProviderContext, type ThemeProviderState } from "@/providers/themeContext";

const LIGHT_THEME = {
  theme: "light",
  setTheme: () => undefined,
  isDarkMode: false,
  accentColor: "orange",
  setAccentColor: () => undefined,
  artworkColors: "both",
  setArtworkColors: () => undefined,
  seekBarShape: "bars",
  setSeekBarShape: () => undefined,
  brandKeyColor: null,
  setBrandKeyColor: () => undefined,
} satisfies ThemeProviderState;

const queue = vi.hoisted(() => ({
  isPaused: false,
  downloadsDisabled: false,
  waitMessage: null as string | null,
  pauseQueue: vi.fn(),
  resumeQueue: vi.fn(),
  getProgress: vi.fn(),
  progressByJobId: new Map(),
  retryItem: vi.fn(),
  deleteItem: vi.fn(async () => undefined),
  reorderItems: vi.fn(async () => true),
}));

const queueFeed = vi.hoisted(() => ({
  queueItems: [] as QueueItemContract[],
  isQueueInitialLoading: false,
  hasQueueRefreshError: false,
  queueRefreshErrorMessage: null as string | null,
  hasMoreQueueItems: false,
  isLoadingMoreQueueItems: false,
  loadMoreQueueItems: vi.fn(async () => undefined),
  refetch: vi.fn(async () => undefined),
}));

vi.mock("@/hooks/useQueueStatus", () => ({ useQueueStatus: () => queue }));
vi.mock("@/hooks/useQueue", () => ({ useQueue: () => queueFeed }));
vi.mock("@/hooks/useBreakpoint", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useBreakpoint")>()),
  useBreakpoint: () => "expanded",
}));
vi.mock("@/hooks/useNoServiceConnected", () => ({ useNoServiceConnected: () => false }));
vi.mock("./QueueList", () => ({ default: () => null }));

import QueuePage from "./QueuePage";

let RealQueueList: typeof import("./QueueList").default;

const makeQueueItem = (overrides: Partial<QueueItemContract> & Pick<QueueItemContract, "id" | "title">): QueueItemContract => ({
  url: null,
  type: "album",
  provider: "tidal",
  providerId: `provider-${overrides.id}`,
  path: null,
  status: "queued",
  progress: 0,
  error: null,
  created_at: "2026-12-28T10:00:00Z",
  updated_at: "2026-12-28T10:00:00Z",
  artist: "Bastille",
  ...overrides,
});

const renderPage = () => render(<MemoryRouter><QueuePage /></MemoryRouter>);

const renderQueueList = (items: QueueItemContract[]) => {
  queueFeed.queueItems = items;
  return render(
    <FluentProvider theme={webLightTheme}>
      <ThemeProviderContext.Provider value={LIGHT_THEME}>
        <MemoryRouter>
          <RealQueueList />
        </MemoryRouter>
      </ThemeProviderContext.Provider>
    </FluentProvider>,
  );
};

beforeAll(async () => {
  ({ default: RealQueueList } = await vi.importActual<typeof import("./QueueList")>("./QueueList"));
});

beforeEach(() => {
  Object.assign(queue, { isPaused: false, downloadsDisabled: false, waitMessage: null, progressByJobId: new Map() });
  queueFeed.queueItems = [];
  vi.clearAllMocks();
  queue.getProgress.mockReset();
});
afterEach(cleanup);

describe("QueuePage", () => {
  it("pauses a running queue and resumes a paused one", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Pause downloads" }));
    expect(queue.pauseQueue).toHaveBeenCalledTimes(1);
    cleanup();

    queue.isPaused = true;
    renderPage();
    expect(screen.queryByRole("button", { name: "Pause downloads" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resume downloads" }));
    expect(queue.resumeQueue).toHaveBeenCalledTimes(1);
  });

  it("disables Pause downloads with the reason when this server never downloads", () => {
    queue.downloadsDisabled = true;
    renderPage();

    const pause = screen.getByRole("button", { name: "Pause downloads" });
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Downloads are disabled")).toBeTruthy();
    expect(screen.getByText(/DISCOGENIUS_DISABLE_DOWNLOADS=1/)).toBeTruthy();
  });
});

describe("QueueList tracks of an album", () => {
  it("shows a downloading album as one row until its tracks are opened", () => {
    queue.getProgress.mockReturnValue({
      progress: 40,
      state: "downloading",
      tracks: [{ title: "Pompeii", trackNum: 1, status: "completed" }, { title: "Things We Lost in the Fire", trackNum: 2, status: "downloading" }],
    });
    renderQueueList([makeQueueItem({ id: 100, title: "Bad Blood", status: "downloading" })]);

    const toggle = screen.getByRole("button", { name: "Tracks of Bad Blood" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("progressbar", { name: "Download progress for Bad Blood" })).toBeTruthy();
    expect(screen.queryByText("Pompeii")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Pompeii")).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.queryByText("Pompeii")).toBeNull();
  });
});

describe("QueueList selection toolbar", () => {
  it("hides the Select toggle when no pending reorderable items exist", () => {
    renderQueueList([makeQueueItem({ id: 100, title: "Wild World", status: "downloading" })]);
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("renders the active selection toolbar as a sticky opaque bar while keeping controls grouped", () => {
    document.documentElement.style.setProperty("--dg-fill-solid-base", "#f3f3f3");
    document.documentElement.style.setProperty("--dg-app-bar-height", "56px");
    try {
      renderQueueList([
        makeQueueItem({ id: 100, title: "Wild World", status: "downloading" }),
        makeQueueItem({ id: 101, title: "Bad Blood" }),
        makeQueueItem({ id: 102, title: "Doom Days" }),
      ]);

      expect(screen.queryByRole("toolbar", { name: "Queue selection actions" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      const toolbar = screen.getByRole("toolbar", { name: "Queue selection actions" });
      const style = getComputedStyle(toolbar);
      expect(style.position).toBe("sticky");
      expect(style.top).toBe("56px");
      expect(style.backgroundColor).toMatch(/^(#f3f3f3|rgb\(243,\s*243,\s*243\))$/i);
      expect(Number(style.zIndex)).toBeGreaterThan(10);
      expect(toolbar).toHaveTextContent("0 selected");
      expect(toolbar).toHaveTextContent("Select all");
      expect(toolbar).toHaveTextContent("Clear");
      expect(toolbar).toHaveTextContent("Move to top");
      expect(toolbar).toHaveTextContent("Remove selected");
    } finally {
      document.documentElement.style.removeProperty("--dg-fill-solid-base");
      document.documentElement.style.removeProperty("--dg-app-bar-height");
    }
  });

  it("lets users enter selection mode via Select and move or remove selected items", async () => {
    renderQueueList([
      makeQueueItem({ id: 101, title: "Bad Blood" }),
      makeQueueItem({ id: 102, title: "Doom Days" }),
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getByText("0 selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move to top" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove selected" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Doom Days" }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move to top" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove selected" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Move to top" }));
    await waitFor(() => {
      expect(queue.reorderItems).toHaveBeenCalledWith({ jobIds: [102], position: "top" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove selected" }));
    await waitFor(() => {
      expect(queue.deleteItem).toHaveBeenCalledWith(102);
    });
  });

  it("keeps Move to top disabled when only the top item is selected and allows removing it", async () => {
    renderQueueList([
      makeQueueItem({ id: 101, title: "Bad Blood" }),
      makeQueueItem({ id: 102, title: "Doom Days" }),
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Bad Blood" }));

    expect(screen.getByRole("button", { name: "Move to top" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove selected" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Remove selected" }));
    await waitFor(() => {
      expect(queue.deleteItem).toHaveBeenCalledWith(101);
    });
  });

  it("preserves right-click entry into selection mode", async () => {
    renderQueueList([
      makeQueueItem({ id: 101, title: "Bad Blood" }),
      makeQueueItem({ id: 102, title: "Doom Days" }),
    ]);

    fireEvent.contextMenu(screen.getByRole("group", { name: "Doom Days queue item" }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move to top" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove selected" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected" }));
    await waitFor(() => {
      expect(queue.deleteItem).toHaveBeenCalledWith(101);
      expect(queue.deleteItem).toHaveBeenCalledWith(102);
    });
  });
});
