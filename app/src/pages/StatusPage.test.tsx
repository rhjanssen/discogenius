import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HealthCheckResultContract, StorageUsageContract, SystemStatusContract } from "@contracts/system-status";
import { api } from "@/services/api";

vi.mock("@/hooks/useLibrary", () => ({
  useLibraryStats: () => ({
    data: {
      artists: { monitored: 9, downloaded: 9 },
      albums: { monitored: 26, downloaded: 22 },
      tracks: { monitored: 170, downloaded: 143 },
      videos: { monitored: 0, downloaded: 0 },
    },
  }),
}));

import StatusPage from "./StatusPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function check(scope: string, status: HealthCheckResultContract["status"], message: string): HealthCheckResultContract {
  return { scope, status, message } as HealthCheckResultContract;
}

function buildStatusPayload(): SystemStatusContract {
  const okCheck = (scope: string, message = `${scope} ok`) => check(scope, "ok", message);
  const providerAuthWarning = check("providers.auth", "warning", "Deezer ARL is invalid or expired (4 downloads wait)");
  const recoveryError = check("files.recovery", "error", "One file change was cut short and could not be repaired. Tasks that change library files wait");
  return {
    version: "2.27.0",
    checkedAt: "2026-11-23T00:00:00.000Z",
    status: "unhealthy",
    runtime: {
      uptimeMs: 60_000,
      commands: {
        sqliteWriteLock: {
          held: false,
          heldForMs: 0,
          queueDepth: 0,
          maxWaitMs: 320,
          totalHoldMs: 4_200,
          averageHoldMs: 4_200,
          longestHoldMs: 4_200,
          heldByLabel: null,
          longestHoldLabel: "curation:audio-library",
          byLabel: [],
        },
      },
    },
    paths: {
      config: okCheck("paths.config"),
      database: okCheck("paths.database"),
      download: okCheck("paths.download"),
      library: {
        music: okCheck("paths.library.music"),
        spatial: okCheck("paths.library.spatial"),
        video: okCheck("paths.library.video"),
      },
      runtime: {
        tiddl: okCheck("paths.runtime.tiddl"),
      },
    },
    tools: {
      ffmpeg: okCheck("tools.ffmpeg"),
      tiddl: okCheck("tools.tiddl"),
    },
    controls: {
      downloadQueue: { disabled: false, isPaused: false, persisted: false, updatedAt: null },
    },
    subsystems: {
      database: {
        schema: okCheck("database.schema"),
        wal: okCheck("database.wal"),
        storage: okCheck("database.storage"),
        deep: okCheck("database.deep"),
        lastDeepResult: null,
      },
      commandQueue: okCheck("commands.queue"),
      scheduledTasks: okCheck("scheduler.tasks"),
      imports: okCheck("imports.health"),
      providerAuth: providerAuthWarning,
    },
    providerAuth: [],
    issues: [providerAuthWarning, recoveryError],
    imports: { unmatchedArtists: [], unmatchedArtistTotal: 0 },
  };
}

const Elsewhere = () => `at ${useLocation().pathname}`;

function buildStoragePayload(overrides: Partial<StorageUsageContract> = {}): StorageUsageContract {
  return {
    measuredAt: "2026-12-26T14:00:00.000Z",
    truncated: false,
    database: {
      bytes: 4 * 1024 ** 3,
      walBytes: 512 * 1024 ** 2,
      shmBytes: 0,
      totalBytes: 4.5 * 1024 ** 3,
    },
    backups: {
      count: 3,
      bytes: 12 * 1024 ** 3,
      partialCount: 0,
      partialBytes: 0,
    },
    artwork: {
      originals: { files: 120, bytes: 250 * 1024 ** 2 },
      proxies: { files: 640, bytes: 45 * 1024 ** 2 },
      other: { files: 0, bytes: 0 },
      totalBytes: 295 * 1024 ** 2,
    },
    ...overrides,
  };
}

function renderStatusPage(
  payload: SystemStatusContract,
  diagnostic?: { status: "error"; message: string },
  connected = true,
  catalog: { source: "servarr" | "musicbrainz"; musicbrainz_host: string } = { source: "servarr", musicbrainz_host: "" },
  storage: StorageUsageContract = buildStoragePayload(),
) {
  vi.spyOn(api, "getAuthStatus").mockResolvedValue({ connected } as never);
  vi.spyOn(api, "getSystemStatus").mockResolvedValue(payload);
  vi.spyOn(api, "getStorageUsage").mockResolvedValue(storage);
  vi.spyOn(api, "getCatalogConfig").mockResolvedValue(catalog as never);
  vi.spyOn(api, "getStreamingProviders").mockResolvedValue({
    providers: [{ id: "tidal", name: "TIDAL", authenticated: true }],
    defaultProviderId: "tidal",
    providerPriority: [],
  } as never);
  vi.spyOn(api, "getProviderDiagnostics").mockResolvedValue({ diagnostics: diagnostic ? [{ kind: "catalog", ...diagnostic }] : [] } as never);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter>
          <Routes>
            <Route path="/" element={<StatusPage />} />
            <Route path="*" element={<Elsewhere />} />
          </Routes>
        </MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
}

describe("Status page", () => {
  it("leads with what needs attention, errors first, each with the place to solve it", async () => {
    renderStatusPage(buildStatusPayload());

    const recovery = await screen.findByText(/cut short and could not be repaired/);
    const auth = screen.getByText("Deezer ARL is invalid or expired (4 downloads wait)");
    expect(recovery.compareDocumentPosition(auth) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("Discogenius 2.27.0")).toBeTruthy();
    expect(screen.queryByText("Everything works")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open services" }));
    expect(await screen.findByText("at /settings/streaming-providers")).toBeTruthy();
  });

  it("does not say everything works when no service can download", async () => {
    renderStatusPage({ ...buildStatusPayload(), status: "healthy", issues: [] }, undefined, false);

    fireEvent.click(await screen.findByRole("button", { name: "Connect a service" }));
    expect(screen.queryByText("Everything works")).toBeNull();
    expect(await screen.findByText("at /settings/streaming-providers")).toBeTruthy();
  });

  it("says so when everything works, and keeps passed checks and technical details folded", async () => {
    renderStatusPage({ ...buildStatusPayload(), status: "healthy", issues: [] });

    expect(await screen.findByText("Everything works")).toBeTruthy();
    expect(screen.queryByText("paths.config ok")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /checks passed/ }));
    expect(screen.getByText("paths.config ok")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Technical details" }));
    expect(screen.getByText("Longest database write: 4.2 s (curation:audio-library)")).toBeTruthy();
  });

  it.each([
    { disabled: false, isPaused: true, text: "Downloads are paused" },
    { disabled: true, isPaused: false, text: "Downloads are turned off on this server" },
  ])("mentions it when nothing downloads: $text", async ({ disabled, isPaused, text }) => {
    const payload = buildStatusPayload();
    payload.controls.downloadQueue = { disabled, isPaused, persisted: true, updatedAt: null };
    renderStatusPage(payload);
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it("shows a service's own problem next to its name", async () => {
    renderStatusPage(buildStatusPayload(), { status: "error", message: "The service does not answer" });
    expect(await screen.findByText("TIDAL")).toBeTruthy();
    expect(await screen.findByText("The service does not answer")).toBeTruthy();
  });

  it("shows the active metadata source and links to its settings", async () => {
    renderStatusPage(buildStatusPayload(), undefined, true, { source: "musicbrainz", musicbrainz_host: "192.168.1.100" });
    expect(await screen.findByText("Local MusicBrainz database")).toBeTruthy();
    expect(screen.getByText("Host: 192.168.1.100")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Note" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(await screen.findByText("at /settings/metadata-source")).toBeTruthy();
  });

  it("links damaged-file warnings to monitoring settings", async () => {
    const payload = buildStatusPayload();
    payload.issues = [
      check("files.damaged", "warning", "2 library files are damaged and could not be decoded. Turn on Upgrade existing files to replace them automatically"),
    ];
    renderStatusPage(payload);

    expect(await screen.findByText(/2 library files are damaged/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open monitoring" }));
    expect(await screen.findByText("at /settings/monitoring")).toBeTruthy();
  });

  it("shows the storage breakdown distinguishing archival covers from cache and links to backups", async () => {
    renderStatusPage(
      buildStatusPayload(),
      undefined,
      true,
      { source: "servarr", musicbrainz_host: "" },
      buildStoragePayload({
        backups: { count: 3, bytes: 12 * 1024 ** 3, partialCount: 1, partialBytes: 100 * 1024 ** 2 },
      }),
    );

    expect(await screen.findByText("Database")).toBeTruthy();
    expect(screen.getByText("4.50 GB")).toBeTruthy();
    expect(screen.getByText("Data 4.00 GB · WAL 512.0 MB")).toBeTruthy();
    expect(screen.getByText("3 backups · 1 partial file (100.0 MB)")).toBeTruthy();
    expect(screen.getByText("Artwork cache (originals)")).toBeTruthy();
    expect(screen.getByText("250.0 MB")).toBeTruthy();
    expect(screen.getByText(/Library folder covers are archival and not counted here/)).toBeTruthy();
    expect(screen.getByText("Artwork cache (display proxies)")).toBeTruthy();
    expect(screen.getByText("45.0 MB")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(api.getStorageUsage).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getAllByRole("button", { name: "Open backups" })[0]);
    expect(await screen.findByText("at /system/backups")).toBeTruthy();
  });
});
