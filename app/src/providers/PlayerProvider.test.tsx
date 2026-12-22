import { useContext } from "react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackListItem } from "@/types/track-list";
import { PlayerBarContext, usePlayer } from "./PlayerContext";
import { PlayerProvider } from "./PlayerProvider";

const track = (id: number): TrackListItem => ({
  id: `track-${id}`,
  title: `Song ${id}`,
  artist_name: "Bastille",
  duration: 180,
  is_downloaded: true,
  files: [{ id, file_type: "track" }] as TrackListItem["files"],
});
const album = [track(1), track(2), track(3)];

function Page() {
  const { toggle, playingTrackId } = usePlayer();
  return (
    <>
      <button onClick={() => toggle("track-2", album)}>Play the second song</button>
      <output>{playingTrackId ?? "nothing"}</output>
      {useContext(PlayerBarContext)}
    </>
  );
}

const audioSource = (container: HTMLElement) => container.querySelector("audio")?.getAttribute("src") ?? "";

describe("PlayerProvider", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
    vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue();
  });

  it("goes on with the next song of the list and closes after the last one", async () => {
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
      </FluentProvider>,
    );
    expect(screen.queryByRole("region", { name: "Player" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Play the second song"));
    const player = await screen.findByRole("region", { name: "Player" });
    expect(within(player).getByText("Song 2")).toBeInTheDocument();
    expect(audioSource(container)).toContain("/mediaFile/stream/2");

    fireEvent.ended(container.querySelector("audio")!);
    await waitFor(() => expect(within(player).getByText("Song 3")).toBeInTheDocument());
    expect(audioSource(container)).toContain("/mediaFile/stream/3");
    expect(within(player).getByRole("button", { name: "Next track" })).toBeDisabled();

    fireEvent.ended(container.querySelector("audio")!);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("nothing"));
    expect(screen.queryByRole("region", { name: "Player" })).not.toBeInTheDocument();
  });

  it("goes back to the previous song", async () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <MemoryRouter><PlayerProvider><Page /></PlayerProvider></MemoryRouter>
      </FluentProvider>,
    );
    fireEvent.click(screen.getByText("Play the second song"));
    fireEvent.click(await screen.findByRole("button", { name: "Previous track" }));
    expect(await screen.findByText("Song 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous track" })).toBeDisabled();
  });
});
