import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { NamingSettingsSection } from "./NamingSettingsSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const naming = {
  artist_folder: "{Artist Name} {mbid-{Artist MbId}}",
  album_track_path_single: "{Album Title}/{track:00} - {Track Title}",
  album_track_path_multi: "{Album Title}/{Medium:00}-{track:00} - {Track Title}",
  video_file: "{Video Title}",
} as any;

function renderSection(updateNamingSettings = vi.fn()) {
  vi.spyOn(api, "previewNamingConfig").mockReturnValue(new Promise(() => undefined));
  const view = render(
    <FluentProvider theme={webLightTheme}>
      <NamingSettingsSection
        pathSettings={null}
        pathErrors={{}}
        updatePathSettings={vi.fn()}
        namingSettings={naming}
        updateNamingSettings={updateNamingSettings}
      />
    </FluentProvider>,
  );
  return { ...view, updateNamingSettings };
}

describe("NamingSettingsSection uncommitted edits", () => {
  it("saves a blurred edit even while the preview is still pending", () => {
    const { updateNamingSettings } = renderSection();
    const input = screen.getByRole("textbox", { name: "Artist Folder" });
    fireEvent.change(input, { target: { value: "{Artist Name}" } });
    fireEvent.blur(input);
    expect(updateNamingSettings).toHaveBeenCalledWith({ artist_folder: "{Artist Name}" });
  });

  it("sends an edit that was never blurred when Settings unmounts", () => {
    const { updateNamingSettings, unmount } = renderSection();
    fireEvent.change(screen.getByRole("textbox", { name: "Artist Folder" }), { target: { value: "{Artist Name}" } });
    expect(updateNamingSettings).not.toHaveBeenCalled();
    unmount();
    expect(updateNamingSettings).toHaveBeenCalledWith({ artist_folder: "{Artist Name}" });
  });

  it("sends nothing on unmount when nothing changed", () => {
    const { updateNamingSettings, unmount } = renderSection();
    unmount();
    expect(updateNamingSettings).not.toHaveBeenCalled();
  });
});

describe("NamingSettingsSection library paths", () => {
  const pathSettings = {
    music_path: "/library/stereo-music",
    spatial_path: "/library/spatial-music",
    video_path: "/library/music-videos",
    env_overrides: {
      video_path: { variable: "VIDEO_PATH", effective_path: "/mnt/videos" },
    },
  } as any;

  function renderPaths(pathErrors = {}, updatePathSettings = vi.fn()) {
    vi.spyOn(api, "previewNamingConfig").mockReturnValue(new Promise(() => undefined));
    render(
      <FluentProvider theme={webLightTheme}>
        <NamingSettingsSection
          pathSettings={pathSettings}
          pathErrors={pathErrors}
          updatePathSettings={updatePathSettings}
          namingSettings={naming}
          updateNamingSettings={vi.fn()}
        />
      </FluentProvider>,
    );
    return updatePathSettings;
  }

  it("shows an environment override as the read-only effective path and names the variable", () => {
    renderPaths();
    const video = screen.getByRole("textbox", { name: "Video Library Path" });
    expect(video).toHaveValue("/mnt/videos");
    expect(video).toHaveAttribute("readonly");
    expect(screen.getByText("Set by the VIDEO_PATH environment variable.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Music Library Path" })).not.toHaveAttribute("readonly");
  });

  it("saves a path on blur, not on every keystroke, and shows a refused path on its field", () => {
    const updatePathSettings = renderPaths({ music_path: "music_path must be an absolute path" });
    const music = screen.getByRole("textbox", { name: "Music Library Path" });
    fireEvent.change(music, { target: { value: "/data/music" } });
    expect(updatePathSettings).not.toHaveBeenCalled();
    fireEvent.blur(music);
    expect(updatePathSettings).toHaveBeenCalledWith({ music_path: "/data/music" });
    expect(screen.getByText("music_path must be an absolute path")).toBeInTheDocument();
  });
});
