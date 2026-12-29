import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { StrayFilesDialog } from "./StrayFilesDialog";

vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDialog() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FluentProvider theme={webLightTheme}><StrayFilesDialog open onClose={onClose} /></FluentProvider>
    </QueryClientProvider>,
  );
  return onClose;
}

it("lists every page with its reason and removes the files of that same scan", async () => {
  vi.spyOn(api, "getLatestStrayFileScan").mockResolvedValue({ inventoryCommandId: 7 });
  vi.spyOn(api, "getStrayFiles").mockImplementation(async (inventoryCommandId, afterPath) => afterPath
    ? { inventoryCommandId, entries: [{ path: "/music/b.lrc", reason: "review_sidecar", eligible: false }], nextCursor: null }
    : { inventoryCommandId, entries: [{ path: "/music/a.txt", reason: "unowned", eligible: true }], nextCursor: "/music/a.txt" });
  const remove = vi.spyOn(api, "removeStrayFiles").mockResolvedValue({ commandId: 9 });
  const onClose = renderDialog();

  await screen.findByText("/music/a.txt");
  screen.getByText("No library item uses this file");
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  await screen.findByText("/music/b.lrc");
  screen.getByText("Kept: belongs to a file under Unmapped files");

  fireEvent.click(screen.getByRole("checkbox", { name: "Also remove folders that end up empty" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove all stray files" }));
  expect(remove).not.toHaveBeenCalled();
  // happy-dom + tabster marks the opening modalizer aria-hidden briefly (see MediaServersSettingsSection.test.tsx).
  const confirmDialog = await screen.findByRole("dialog", { name: "Remove all stray files?", hidden: true });
  expect(confirmDialog).toHaveTextContent(/permanently deleted/i);
  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete permanently", hidden: true }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(remove).toHaveBeenCalledWith(7, false);
});

it("cancels stray file removal without deleting when Cancel is clicked", async () => {
  vi.spyOn(api, "getLatestStrayFileScan").mockResolvedValue({ inventoryCommandId: 7 });
  vi.spyOn(api, "getStrayFiles").mockResolvedValue({
    inventoryCommandId: 7,
    entries: [{ path: "/music/a.txt", reason: "unowned", eligible: true }],
    nextCursor: null,
  });
  const remove = vi.spyOn(api, "removeStrayFiles").mockResolvedValue({ commandId: 9 });
  const onClose = renderDialog();

  await screen.findByText("/music/a.txt");
  fireEvent.click(screen.getByRole("button", { name: "Remove all stray files" }));
  const confirmDialog = await screen.findByRole("dialog", { name: "Remove all stray files?", hidden: true });
  expect(confirmDialog).toHaveTextContent(/permanently deleted/i);
  expect(remove).not.toHaveBeenCalled();

  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Cancel", hidden: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Remove all stray files?", hidden: true })).toBeNull());
  expect(remove).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  screen.getByText("/music/a.txt");
});

it("warns when more files matched the scan than are currently shown", async () => {
  vi.spyOn(api, "getLatestStrayFileScan").mockResolvedValue({ inventoryCommandId: 7 });
  vi.spyOn(api, "getStrayFiles").mockResolvedValue({
    inventoryCommandId: 7,
    entries: [
      { path: "/music/a.txt", reason: "unowned", eligible: true },
      { path: "/music/b.txt", reason: "unowned", eligible: true },
    ],
    nextCursor: "/music/b.txt",
  });
  const remove = vi.spyOn(api, "removeStrayFiles").mockResolvedValue({ commandId: 9 });
  renderDialog();

  await screen.findByText("/music/a.txt");
  fireEvent.click(screen.getByRole("button", { name: "Remove all stray files" }));
  const confirmDialog = await screen.findByRole("dialog", { name: "Remove all stray files?", hidden: true });
  expect(confirmDialog).toHaveTextContent(/more than 2 files matched/i);
  expect(remove).not.toHaveBeenCalled();
});

it("explains that a folder scan is needed first and offers nothing to remove", async () => {
  vi.spyOn(api, "getLatestStrayFileScan").mockRejectedValue(new Error("Run Scan Library Files first."));
  renderDialog();
  await screen.findByText("Run Scan Library Files first.");
  expect(screen.getByRole("button", { name: "Remove all stray files" })).toBeDisabled();
});

it("keeps horizontal viewport inset on narrow screens", async () => {
  vi.spyOn(api, "getLatestStrayFileScan").mockResolvedValue({ inventoryCommandId: 7 });
  vi.spyOn(api, "getStrayFiles").mockResolvedValue({
    inventoryCommandId: 7,
    entries: [{ path: "/music/very/long/path/to/stray.txt", reason: "unowned", eligible: true }],
    nextCursor: null,
  });
  renderDialog();

  await screen.findByText("/music/very/long/path/to/stray.txt");
  const dialog = screen.getByRole("dialog", { name: "Stray files", hidden: true });
  const style = getComputedStyle(dialog);
  expect(style.width).toMatch(new RegExp(`^calc\\((100vw|${window.innerWidth}px) - 2 \\* 16px\\)$`));
  expect(style.maxWidth).toBe("600px");
});
