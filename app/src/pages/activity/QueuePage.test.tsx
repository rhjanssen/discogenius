import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({
  isPaused: false,
  downloadsDisabled: false,
  pauseQueue: vi.fn(),
  resumeQueue: vi.fn(),
}));

vi.mock("@/hooks/useQueueStatus", () => ({ useQueueStatus: () => queue }));
vi.mock("@/hooks/useProviderConnection", () => ({
  useProviderConnection: () => ({ canAccessShell: true, remoteCatalogAvailable: true, isSessionExpired: false }),
}));
vi.mock("./QueueList", () => ({ default: () => null }));

import QueuePage from "./QueuePage";

const renderPage = () => render(<MemoryRouter><QueuePage /></MemoryRouter>);

beforeEach(() => {
  Object.assign(queue, { isPaused: false, downloadsDisabled: false });
  vi.clearAllMocks();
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
