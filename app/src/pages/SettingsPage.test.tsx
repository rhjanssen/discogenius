import axe from "axe-core";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import SettingsPage from "./SettingsPage";

const breakpoint = vi.hoisted(() => ({ current: "compact" }));
vi.mock("@/hooks/useBreakpoint", async (original) => ({ ...await original<object>(), useBreakpoint: () => breakpoint.current }));
vi.mock("@/providers/themeContext", () => ({ useTheme: () => ({ theme: "system", setTheme: vi.fn() }) }));
vi.mock("@/hooks/useGlobalEvents", () => ({ useGlobalEvents: () => null }));
vi.mock("@/providers/appAuthContext", () => ({ useAppAuth: () => ({ isAuthActive: false, signOut: vi.fn() }) }));

const monitoring = { enabled: true, monitorNewArtists: false, removeUnmonitoredFiles: false, recycleBinDays: 7, removeStrayFiles: false };

function renderSettings(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter initialEntries={[path]}>
          <Routes><Route path="/settings/:section?" element={<SettingsPage />} /></Routes>
        </MemoryRouter>
      </FluentProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  breakpoint.current = "compact";
  vi.spyOn(api, "getQualityConfig").mockResolvedValue({ audio_quality: "max" } as never);
  vi.spyOn(api, "getMetadataConfig").mockResolvedValue({} as never);
  vi.spyOn(api, "getPathConfig").mockResolvedValue({ env_overrides: {} } as never);
  vi.spyOn(api, "getNamingConfig").mockResolvedValue({} as never);
});

it("asks the server only for what the open category edits, when each is a page of its own", async () => {
  const providers = vi.spyOn(api, "getStreamingProviders").mockReturnValue(new Promise(() => undefined));
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: monitoring });
  renderSettings("/settings/monitoring");
  expect(await screen.findByRole("heading", { name: "Monitoring" })).toBeInTheDocument();
  expect(providers).not.toHaveBeenCalled();
});

it("shows an error with Retry instead of made-up values when settings cannot be read", async () => {
  const load = vi.spyOn(api, "getMonitoringStatus").mockRejectedValue(new Error("Server unreachable"));
  renderSettings("/settings/monitoring");
  expect(await screen.findByText("Settings unavailable")).toBeInTheDocument();
  expect(screen.queryByRole("switch")).toBeNull();
  load.mockResolvedValue({ running: true, checking: false, config: monitoring });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect((await screen.findAllByRole("switch")).length).toBeGreaterThan(0);
});

it("puts a switch back when the server refuses the change", async () => {
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: monitoring });
  const save = vi.spyOn(api, "updateMonitoringConfig").mockRejectedValue(new Error("Read-only"));
  renderSettings("/settings/monitoring");
  const newArtists = await screen.findByRole("switch", { name: /newly found artists/i });
  expect(newArtists).not.toBeChecked();
  fireEvent.click(newArtists);
  expect(save).toHaveBeenCalledWith({ monitorNewArtists: true });
  await waitFor(() => expect(newArtists).not.toBeChecked());
});

it.each([
  { recycleBinDays: 0, text: /3 files in 2 folders would be removed with their covers and lyrics, 3\.0 MB in total\. They are permanently deleted at once and can't be brought back\./ },
  { recycleBinDays: 7, text: /3 files in 2 folders would be removed with their covers and lyrics, 3\.0 MB in total\. They stay in the recycle folder for 7 days\./ },
])("shows what goes before it starts removing unmonitored files without overriding recycleBinDays=$recycleBinDays", async ({ recycleBinDays, text }) => {
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: { ...monitoring, recycleBinDays } });
  const preview = { files: 3, bytes: 3 * 1024 * 1024, movedFiles: 1, folderCount: 2, folders: [{ path: "/music/Hits", files: 2, bytes: 2 * 1024 * 1024 }] };
  vi.spyOn(api, "getUnmonitoredFilesPreview").mockResolvedValue(preview);
  const save = vi.spyOn(api, "updateMonitoringConfig").mockResolvedValue({} as never);
  renderSettings("/settings/monitoring");
  fireEvent.click(await screen.findByRole("switch", { name: "Remove unmonitored files" }));
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.getByText("/music/Hits")).toBeInTheDocument();
  expect(screen.getByText("And 1 more folder.")).toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
  expect(save).toHaveBeenCalledWith({ removeUnmonitoredFiles: true });
});

it("explains immediate permanent deletion when preview is empty and recycle bin is off", async () => {
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: { ...monitoring, recycleBinDays: 0 } });
  vi.spyOn(api, "getUnmonitoredFilesPreview").mockResolvedValue({ files: 0, bytes: 0, movedFiles: 0, folderCount: 0, folders: [] });
  renderSettings("/settings/monitoring");
  fireEvent.click(await screen.findByRole("switch", { name: "Remove unmonitored files" }));
  expect(await screen.findByText(/Nothing would be removed now\. Files removed later are permanently deleted at once and can't be brought back\./)).toBeInTheDocument();
  expect(screen.queryByText(/0 days/i)).toBeNull();
});

it("toggles the recycle bin explicitly and reveals retention days and custom folder when enabled", async () => {
  const status = vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: { ...monitoring, recycleBinDays: 0, recycleBinPath: "" } });
  const save = vi.spyOn(api, "updateMonitoringConfig").mockImplementation(async (updates) => {
    const next = { ...monitoring, recycleBinDays: 0, recycleBinPath: "", ...updates };
    status.mockResolvedValue({ running: true, checking: false, config: next });
    return { success: true, config: next };
  });
  renderSettings("/settings/monitoring");

  const toggle = await screen.findByRole("switch", { name: "Use recycle bin" });
  expect(toggle).not.toBeChecked();
  expect(screen.queryByRole("spinbutton", { name: "Recycle bin cleanup (days)" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Recycle bin folder" })).toBeNull();

  fireEvent.click(toggle);
  expect(save).toHaveBeenCalledWith({ recycleBinDays: 14 });
  const days = await screen.findByRole("spinbutton", { name: "Recycle bin cleanup (days)" });
  expect(days).toHaveValue("14");
  const folder = screen.getByRole("textbox", { name: "Recycle bin folder" });
  fireEvent.change(folder, { target: { value: "/trash/discogenius" } });
  fireEvent.blur(folder);
  expect(save).toHaveBeenCalledWith({ recycleBinPath: "/trash/discogenius" });

  fireEvent.click(screen.getByRole("switch", { name: "Use recycle bin" }));
  expect(save).toHaveBeenCalledWith({ recycleBinDays: 0 });
  await waitFor(() => expect(screen.queryByRole("spinbutton", { name: "Recycle bin cleanup (days)" })).toBeNull());
});

it("goes to the list for a category that does not exist", async () => {
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: monitoring });
  renderSettings("/settings/nope");
  expect(await screen.findByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument();
});

it.each([
  ["media-management", "textbox", "Music"],
  ["metadata", "combobox", "Write tags"],
  ["metadata-source", "radio", /MusicBrainz metadata through Servarr/],
  ["audio-quality", "radiogroup", "Audio quality"],
  ["music-videos", "checkbox", "Lyric"],
  ["curation", "switch", "Remove duplicates"],
  ["monitoring", "switch", "Remove unmonitored files"],
  ["streaming-providers", "button", "Add service"],
  ["media-servers", "switch", "Update Plex"],
  ["notifications", "switch", "Send messages"],
  ["appearance", "radio", "Light"],
  ["about", "heading", "About"],
])("%s: every control has a name", async (section, role, name) => {
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: monitoring });
  vi.spyOn(api, "getCreditedAlbums").mockResolvedValue({ shared: { albums: 0, files: 0, bytes: 0 }, appearsOn: { albums: 0, files: 0, bytes: 0 } });
  vi.spyOn(api, "getCurationConfig").mockResolvedValue({ include_videos: true } as never);
  vi.spyOn(api, "getCatalogConfig").mockResolvedValue({ source: "musicbrainz", musicbrainz_host: "" } as never);
  vi.spyOn(api, "getStreamingProviders").mockResolvedValue({ providers: [] } as never);
  vi.spyOn(api, "getProviderAuthHealth").mockResolvedValue({ providers: [] } as never);
  vi.spyOn(api, "getMediaServersConfig").mockResolvedValue({ plex_enabled: false, jellyfin_enabled: false } as never);
  vi.spyOn(api, "getNotificationsConfig").mockResolvedValue({ enabled: false, service: "ntfy", url: "", token_configured: false });
  vi.spyOn(api, "getAppReleaseInfo").mockResolvedValue({ version: "2.33.0" } as never);
  vi.spyOn(api, "previewNamingConfig").mockReturnValue(new Promise(() => undefined));
  renderSettings(`/settings/${section}`);
  expect(await screen.findByRole(role, { name })).toBeInTheDocument();
  expect((await axe.run(screen.getByTestId("settings-layout"), { rules: { "color-contrast": { enabled: false } } })).violations).toEqual([]);
}, 30_000);

it("shows every category on one page on a wide window, and keeps the opened one at the top", async () => {
  breakpoint.current = "expanded";
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const shown: string[] = [];
  Element.prototype.scrollIntoView = function () { shown.push(this.id); };
  vi.spyOn(api, "getMonitoringStatus").mockResolvedValue({ running: true, checking: false, config: monitoring });
  vi.spyOn(api, "getAppReleaseInfo").mockResolvedValue({ version: "2.33.0" } as never);
  vi.spyOn(api, "getNotificationsConfig").mockResolvedValue({ enabled: false, service: "ntfy", url: "", token_configured: false });
  renderSettings("/settings/notifications");
  for (const name of ["Media management", "Monitoring", "Notifications", "About"]) {
    expect(await screen.findByRole("heading", { name, level: 2 })).toBeInTheDocument();
  }
  await waitFor(() => expect(shown).toEqual(["settings-notifications"]));
  fireEvent.click(screen.getByRole("link", { name: "About" }));
  await waitFor(() => expect(shown).toEqual(["settings-notifications", "settings-about"]));
});

it("names both metadata modes clearly and moves host transport details into a help popover", async () => {
  vi.spyOn(api, "getCatalogConfig").mockResolvedValue({ source: "musicbrainz", musicbrainz_host: "192.168.1.100" } as never);
  renderSettings("/settings/metadata-source");

  expect(await screen.findByRole("radio", { name: /MusicBrainz metadata through Servarr/ })).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: /Local MusicBrainz database/ })).toBeInTheDocument();
  expect(screen.queryByText(/ports 5432 and 5000/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "About MusicBrainz host" }));
  expect(await screen.findByText(/ports 5432 and 5000/)).toBeInTheDocument();
});
