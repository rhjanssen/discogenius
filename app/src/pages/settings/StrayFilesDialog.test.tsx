import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(remove).toHaveBeenCalledWith(7, false);
});

it("explains that a folder scan is needed first and offers nothing to remove", async () => {
  vi.spyOn(api, "getLatestStrayFileScan").mockRejectedValue(new Error("Run Scan Library Files first."));
  renderDialog();
  await screen.findByText("Run Scan Library Files first.");
  expect(screen.getByRole("button", { name: "Remove all stray files" })).toBeDisabled();
});
