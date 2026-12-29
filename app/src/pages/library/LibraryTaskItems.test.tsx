import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/toaster";
import { api } from "@/services/api";
import { ScanLibraryButton } from "./LibraryTaskItems";

vi.mock("@/hooks/useStatusOverview", () => ({ useStatusOverview: () => ({ taskQueueStats: [] }) }));

afterEach(() => { vi.restoreAllMocks(); });

it("scans the music folder of a new user and says where to follow it", async () => {
  const scan = vi.spyOn(api, "scanRootFolders").mockResolvedValue({});
  render(<FluentProvider theme={webLightTheme}><Toaster /><ScanLibraryButton /></FluentProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Scan your music folder" }));
  expect(await screen.findByText("Scan library files queued")).toBeTruthy();
  expect(screen.getByText(/^Reconciles library folders and sidecars on disk \(does not rewrite tags or download upgrades\)\./)).toBeTruthy();
  expect(scan).toHaveBeenCalledOnce();
});
