import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { MediaServersConfigContract } from "@contracts/config";
import { api } from "@/services/api";
import { MediaServersSettingsSection } from "./MediaServersSettingsSection";

describe("MediaServersSettingsSection", () => {
  let config: MediaServersConfigContract;
  let update: MockInstance<Parameters<typeof api.updateMediaServersConfig>, ReturnType<typeof api.updateMediaServersConfig>>;

  beforeEach(() => {
    config = {
      plex_enabled: false, plex_url: "", plex_token_configured: false, plex_music_path: "", plex_spatial_path: "", plex_video_path: "",
      jellyfin_enabled: false, jellyfin_url: "", jellyfin_api_key_configured: false, jellyfin_music_path: "", jellyfin_spatial_path: "", jellyfin_video_path: "",
    };
    vi.spyOn(api, "getMediaServerComparison").mockResolvedValue({ status: "never", message: "" });
    vi.spyOn(api, "getMediaServerPlaylistSync").mockResolvedValue({ status: "never", message: "" });
    vi.spyOn(api, "getMediaServersConfig").mockImplementation(async () => ({ ...config }));
    update = vi.spyOn(api, "updateMediaServersConfig").mockImplementation(async ({ plex_token, ...updates }) => {
      Object.assign(config, updates, plex_token ? { plex_token_configured: true } : {});
    });
    render(
      <FluentProvider theme={webLightTheme}>
        <QueryClientProvider client={new QueryClient()}><MediaServersSettingsSection /></QueryClientProvider>
      </FluentProvider>,
    );
  });

  const type = (label: string, value: string) => {
    const input = screen.getByLabelText(label);
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
  };

  it("sets up Plex, tells which library has each folder and offers the folders of Plex", async () => {
    const test = vi.spyOn(api, "testMediaServer").mockResolvedValue({
      status: "warning",
      message: "Connected, but Plex does not know every folder below.",
      folders: [
        { key: "music", path: "/music", libraries: ["Music"] },
        { key: "spatial", path: "/library/spatial", libraries: [] },
        { key: "video", path: "/library/videos", libraries: [] },
      ],
      server_folders: [{ library: "Music", path: "/music" }, { library: "Atmos", path: "/atmos" }],
    });
    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    await screen.findByLabelText("Address");
    const button = screen.getByRole("button", { name: "Test connection" });
    expect(button).toHaveAttribute("aria-disabled", "true");

    type("Address", " http://plex:32400 ");
    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveValue("http://plex:32400"));
    type("Token", "secret");
    await screen.findByPlaceholderText("Saved. Type to replace it");
    expect(screen.getByLabelText("Token")).toHaveValue("");
    expect(update.mock.calls.map(([updates]) => updates)).toEqual([
      { plex_enabled: true }, { plex_url: "http://plex:32400" }, { plex_token: "secret" },
    ]);

    fireEvent.click(button);
    expect(await screen.findByText("Connected, but Plex does not know every folder below.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Stereo" })).toHaveAccessibleDescription("In “Music”.");
    const spatial = screen.getByRole("combobox", { name: "Dolby Atmos" });
    expect(spatial).toHaveAccessibleDescription(/No Plex library has this folder/);
    expect(screen.getByRole("combobox", { name: "Music videos" })).toHaveAccessibleDescription(/Global Music Videos/);
    fireEvent.click(spatial);
    fireEvent.click(await screen.findByRole("option", { name: "/atmos (Atmos)" }));
    await waitFor(() => expect(config.plex_spatial_path).toBe("/atmos"));
    expect(spatial).toHaveValue("/atmos");
    await waitFor(() => expect(test).toHaveBeenCalledTimes(2));
  });

  it("tests what is in the field someone was still typing in", async () => {
    config.jellyfin_url = "http://old:8096";
    config.jellyfin_api_key_configured = true;
    let tested: string | undefined;
    vi.spyOn(api, "testMediaServer").mockImplementation(async () => {
      tested = config.jellyfin_url;
      return { status: "ok", message: "Connected.", folders: [], server_folders: [] };
    });
    const save = update.getMockImplementation()!;
    update.mockImplementation(async (updates) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return save(updates);
    });
    fireEvent.click(await screen.findByRole("switch", { name: /Update Jellyfin/ }));
    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveValue("http://old:8096"));
    type("Address", "http://new:8096");
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected.")).toBeInTheDocument();
    expect(tested).toBe("http://new:8096");
  });

  it("does not save a field that did not change", async () => {
    config.jellyfin_enabled = true;
    config.jellyfin_url = "http://jellyfin:8096";
    fireEvent.click(await screen.findByRole("switch", { name: /Update Jellyfin/ }));
    await screen.findByLabelText("API key");
    update.mockClear();
    fireEvent.blur(screen.getByLabelText("Address"));
    type("Address", "http://jellyfin:8096");
    expect(update).not.toHaveBeenCalled();
  });

  it("compares the albums first, confirms before repairing, and sends fix=true only after confirmation", async () => {
    Object.assign(config, { jellyfin_url: "http://jellyfin:8096", jellyfin_api_key_configured: true });
    const compare = vi.spyOn(api, "compareMediaServer")
      .mockResolvedValue({ status: "done", message: "Compared 3 albums. Shown more than once: Making Movies." });
    fireEvent.click(await screen.findByRole("switch", { name: /Update Jellyfin/ }));
    const button = await screen.findByRole("button", { name: "Compare" });
    expect(screen.queryByRole("button", { name: "Repair in Jellyfin" })).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByText(/Shown more than once: Making Movies/)).toBeInTheDocument();
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenLastCalledWith("jellyfin", false);

    fireEvent.click(screen.getByRole("button", { name: "Repair in Jellyfin" }));
    const dialog = await screen.findByRole("dialog", { hidden: true });
    expect(dialog).toHaveTextContent(/merg/i);
    expect(dialog).toHaveTextContent(/MusicBrainz/i);
    expect(compare).toHaveBeenCalledTimes(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", hidden: true }));
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
    expect(compare).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Repair in Jellyfin" }));
    const confirmedDialog = await screen.findByRole("dialog", { hidden: true });
    fireEvent.click(within(confirmedDialog).getByRole("button", { name: "Repair", hidden: true }));
    await waitFor(() => expect(compare).toHaveBeenCalledTimes(2));
    expect(compare).toHaveBeenLastCalledWith("jellyfin", true);
  });

  it("triggers manual playlist sync and displays status caption on the media server card", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/v1/config/media-servers/plex/playlists-sync") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ status: "done", message: "Plex: 2 created, 0 updated, 0 deleted, 1 unchanged" }),
          { status: 202, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ status: "never", message: "" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    const syncButton = await screen.findByRole("button", { name: "Sync playlists" });
    fireEvent.click(syncButton);

    expect(await screen.findByText("Plex: 2 created, 0 updated, 0 deleted, 1 unchanged")).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/v1\/config\/media-servers\/plex\/playlists-sync$/),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("mentions playlist sync and moves compare/repair explanation into a help popover", async () => {
    Object.assign(config, { plex_enabled: true, plex_url: "http://plex:32400", plex_token_configured: true });
    expect(await screen.findAllByText(/syncs followed playlists via its API/)).toHaveLength(2);
    expect(screen.queryByText(/never modifies Plex/)).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: /Update Plex/ }));
    fireEvent.click(await screen.findByRole("button", { name: "About Plex compare and repair" }));
    expect(await screen.findByText(/never modifies Plex/)).toBeInTheDocument();
  });

  it("hides Repair when repairableCount is 0 and shows the count in ConfirmDialog when repairableCount > 0", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    vi.spyOn(api, "getMediaServerComparison").mockResolvedValue({
      status: "done",
      message: "Compared 10 albums. Each has the right MusicBrainz ID and is shown once.",
      repairableCount: 0,
    });
    const compare = vi.spyOn(api, "compareMediaServer").mockResolvedValue({
      status: "done",
      message: "Compared 10 albums. Shown more than once: Making Movies.",
      repairableCount: 3,
    });

    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    expect(await screen.findByText(/Compared 10 albums\. Each has the right MusicBrainz ID/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Repair in Plex" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const repairButton = await screen.findByRole("button", { name: "Repair in Plex" });
    expect(compare).toHaveBeenCalledWith("plex", false);

    fireEvent.click(repairButton);
    const dialog = await screen.findByRole("dialog", { hidden: true });
    expect(dialog).toHaveTextContent(/3 issues/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", hidden: true }));
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  });

  it("hides Repair for pre-existing comparison rows whose message reports 0 issues", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    vi.spyOn(api, "getMediaServerComparison").mockResolvedValue({
      status: "done",
      message: "Compared 5 albums. Each has the right MusicBrainz ID and is shown once.",
    });
    vi.spyOn(api, "compareMediaServer").mockResolvedValue({
      status: "done",
      message: "Compared 0 albums.",
    });

    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    expect(await screen.findByText(/Compared 5 albums\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Repair in Plex" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByText("Compared 0 albums.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Repair in Plex" })).not.toBeInTheDocument();
  });

  it("associates every form field with an id or name and a matching label", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    await screen.findByLabelText("Address");

    const fields = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
    expect(fields.length).toBeGreaterThanOrEqual(7);

    for (const field of fields) {
      expect(Boolean(field.id || field.name), `missing id/name on ${field.outerHTML}`).toBe(true);
      const label = field.id
        ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)
        : field.closest("label");
      expect(label, `missing <label> for ${field.outerHTML}`).not.toBeNull();
    }
  });

  it("hides the comparison details accordion when the structured report has 0 issues", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    vi.spyOn(api, "getMediaServerComparison").mockResolvedValue({
      status: "done",
      message: "Compared 12 albums. Each has the right MusicBrainz ID and is shown once.",
      repairableCount: 0,
      report: {
        albums: 12,
        split: [],
        splitTotal: 0,
        misidentified: [],
        misidentifiedTotal: 0,
        mixed: [],
        mixedTotal: 0,
        fixed: 0,
        errors: [],
        errorsTotal: 0,
      },
    });

    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    expect(await screen.findByText(/Compared 12 albums\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /View details/i })).not.toBeInTheDocument();
  });

  it("renders a collapsible View details accordion grouping split, misidentified, mixed, and error items", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    vi.spyOn(api, "getMediaServerComparison").mockResolvedValue({
      status: "done",
      message: "Compared 15 albums. Shown more than once: Dire Straits, Making Movies.",
      repairableCount: 3,
      report: {
        albums: 15,
        split: [
          { kind: "artist", title: "Dire Straits" },
          { kind: "album", title: "Making Movies" },
        ],
        splitTotal: 2,
        misidentified: [
          { kind: "album", title: "Brothers in Arms" },
        ],
        misidentifiedTotal: 205,
        mixed: ["Bad Blood (Combined)"],
        mixedTotal: 1,
        fixed: 0,
        errors: ["Plex returned 500 for Making Movies"],
        errorsTotal: 1,
      },
    });

    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    const toggle = await screen.findByRole("button", { name: /View details/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Brothers in Arms")).not.toBeInTheDocument();
    expect(screen.queryByText("Bad Blood (Combined)")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Dire Straits")).toBeInTheDocument();
    expect(screen.getByText("Making Movies")).toBeInTheDocument();
    expect(screen.getByText("Brothers in Arms")).toBeInTheDocument();
    expect(screen.getByText("Bad Blood (Combined)")).toBeInTheDocument();
    expect(screen.getByText(/split.*manually in Plex|manual.*Plex/i)).toBeInTheDocument();
    expect(screen.getByText("Plex returned 500 for Making Movies")).toBeInTheDocument();
    expect(screen.getByText(/Showing first 1 of 205/i)).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("shows View details for mixed-only reports while keeping Repair hidden", async () => {
    Object.assign(config, { plex_url: "http://plex:32400", plex_token_configured: true });
    vi.spyOn(api, "getMediaServerComparison").mockResolvedValue({
      status: "done",
      message: "Compared 4 albums. Several editions together in one album, which only you can split: Making Movies.",
      repairableCount: 0,
      report: {
        albums: 4,
        split: [],
        splitTotal: 0,
        misidentified: [],
        misidentifiedTotal: 0,
        mixed: ["Making Movies"],
        mixedTotal: 1,
        fixed: 0,
        errors: [],
        errorsTotal: 0,
      },
    });

    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    const toggle = await screen.findByRole("button", { name: /View details/i });
    expect(screen.queryByRole("button", { name: "Repair in Plex" })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(await screen.findByText("Making Movies")).toBeInTheDocument();
    expect(screen.getByText(/split.*manually in Plex|manual.*Plex/i)).toBeInTheDocument();
  });

  it("renders accessible playlist sync help popovers for Plex and Jellyfin", async () => {
    fireEvent.click(await screen.findByRole("switch", { name: /Update Plex/ }));
    const plexHelp = await screen.findByRole("button", { name: "About Plex playlist sync" });
    fireEvent.click(plexHelp);
    expect(await screen.findByText(/Discogenius-managed playlists in Plex/i)).toBeInTheDocument();
    expect(screen.getByText(/user-created playlists/i)).toBeInTheDocument();
    fireEvent.click(plexHelp);

    fireEvent.click(screen.getByRole("switch", { name: /Update Jellyfin/ }));
    const jellyfinHelp = await screen.findByRole("button", { name: "About Jellyfin playlist sync" });
    fireEvent.click(jellyfinHelp);
    expect(await screen.findByText(/Discogenius-managed playlists in Jellyfin/i)).toBeInTheDocument();
  });
});
