import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { MediaServersConfigContract } from "@contracts/config";
import { api } from "@/services/api";
import { MediaServersSettingsSection } from "./MediaServersSettingsSection";

describe("MediaServersSettingsSection", () => {
  let config: MediaServersConfigContract;
  let update: MockInstance<Parameters<typeof api.updateMediaServersConfig>, ReturnType<typeof api.updateMediaServersConfig>>;

  beforeEach(() => {
    config = {
      plex_enabled: false, plex_url: "", plex_token_configured: false, plex_music_section_id: "", plex_path_from: "", plex_path_to: "",
      jellyfin_enabled: false, jellyfin_url: "", jellyfin_api_key_configured: false, jellyfin_path_from: "", jellyfin_path_to: "",
    };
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

  it("sets up Plex, tells which folder it does not know and offers its music libraries", async () => {
    const test = vi.spyOn(api, "testMediaServer").mockResolvedValue({
      status: "warning",
      message: "Connected, but Plex does not have /library/music.",
      libraries: [{ id: "1", title: "Music", folders: [] }, { id: "5", title: "Atmos", folders: [] }],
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
    expect(await screen.findByText("Connected, but Plex does not have /library/music.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Music library"), { target: { value: "5" } });
    await waitFor(() => expect(config.plex_music_section_id).toBe("5"));
    expect(screen.getByLabelText("Music library")).toHaveValue("5");
    await waitFor(() => expect(test).toHaveBeenCalledTimes(2));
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
});
