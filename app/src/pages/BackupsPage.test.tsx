import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupsContract } from "@contracts/backups";
import { api } from "@/services/api";
import BackupsPage from "./BackupsPage";

vi.mock("@/hooks/useDebouncedQueryInvalidation", () => ({ useDebouncedQueryInvalidation: () => undefined }));

describe("BackupsPage", () => {
  let state: BackupsContract;

  beforeEach(() => {
    state = {
      backups: [{ name: "discogenius_backup_a.db", size: 3 * 1024 ** 3, time: "2026-12-20T03:00:00Z" }],
      folder: "/config/Backups", kept: 3, retentionDays: 30, running: false, restore: null,
    };
    const config = { retention_count: 3, retention_days: 30 };
    vi.spyOn(api, "getBackups").mockImplementation(async () => ({ ...state }));
    vi.spyOn(api, "getBackupConfig").mockImplementation(async () => ({ ...config }));
    vi.spyOn(api, "updateBackupConfig").mockImplementation(async (updates) => {
      Object.assign(config, updates);
      if (updates.retention_count !== undefined) state.kept = updates.retention_count;
      if (updates.retention_days !== undefined) state.retentionDays = updates.retention_days;
      return { success: true };
    });
    vi.spyOn(api, "createBackup").mockImplementation(async () => { state.running = true; });
    vi.spyOn(api, "restoreBackup").mockImplementation(async (name) => { state.restore = { name, error: null }; });
    vi.spyOn(api, "cancelRestore").mockImplementation(async () => { state.restore = null; });
    vi.spyOn(api, "deleteBackup").mockImplementation(async (name) => {
      state.backups = state.backups.filter((backup) => backup.name !== name);
    });
    render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}><BackupsPage /></QueryClientProvider>
      </FluentProvider>,
    );
  });

  const confirm = async (name: string) =>
    fireEvent.click(within(await screen.findByRole("dialog", { hidden: true })).getByRole("button", { name, hidden: true }));

  it("restores after a restart, and that can be cancelled", async () => {
    expect(await screen.findByText("3.00 GB")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Restore the backup of/ }));
    expect(api.restoreBackup).not.toHaveBeenCalled();
    await confirm("Restore");
    expect(await screen.findByText(/^Restart Discogenius to restore the backup of/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel restore", hidden: true }));
    await waitFor(() => expect(screen.queryByText(/^Restart Discogenius/)).toBeNull());
  });

  it("makes and deletes a backup", async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^Delete the backup of/ }));
    await confirm("Delete");
    expect(await screen.findByText("No backups yet")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Back up now", hidden: true }));
    expect(await screen.findByText("Backing up")).toBeInTheDocument();
  });

  it("updates backup retention settings and refreshes the summary", async () => {
    expect(await screen.findByText(/keeps the newest 3 \(up to 30 days old\)/)).toBeInTheDocument();
    const countInput = await screen.findByRole("spinbutton", { name: "Backups to keep" });
    fireEvent.change(countInput, { target: { value: "5" } });
    fireEvent.blur(countInput);
    await waitFor(() => expect(api.updateBackupConfig).toHaveBeenCalledWith({ retention_count: 5 }));
    expect(await screen.findByText(/keeps the newest 5 \(up to 30 days old\)/)).toBeInTheDocument();
  });

  it("shows the failure reason when loading backups fails and retries", async () => {
    cleanup();
    let fail = true;
    vi.spyOn(api, "getBackups").mockImplementation(async () => {
      if (fail) {
        fail = false;
        throw new Error("Disk offline");
      }
      return { ...state };
    });
    render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <BackupsPage />
        </QueryClientProvider>
      </FluentProvider>,
    );
    expect(await screen.findByText("Backups unavailable")).toBeInTheDocument();
    expect(screen.getByText("Disk offline")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("3.00 GB")).toBeInTheDocument();
  });
});
