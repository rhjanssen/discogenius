import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/services/api";
import { useTrackPlayback, type PlayableTrack } from "@/hooks/useTrackPlayback";

const toastMock = vi.fn();
vi.mock("@/hooks/useToast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

describe("useTrackPlayback fallback error handling", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    toastMock.mockReset();
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  it("stops after a single fallback attempt when both local and preview streams fail", async () => {
    const signSpy = vi.spyOn(api, "signTrackPreviewStream").mockResolvedValue({
      url: "https://preview.example/stream.mp3",
      hlsUrl: undefined,
      quality: "HIGH",
    } as any);

    const track: PlayableTrack = {
      id: "trk-1",
      preview_provider: "tidal",
      preview_provider_track_id: "prov-1",
      downloaded: true,
      files: [
        {
          id: 10,
          file_type: "track",
          extension: "flac",
          codec: "flac",
        },
      ],
    };

    let hookApi!: ReturnType<typeof useTrackPlayback>;
    function Harness() {
      hookApi = useTrackPlayback();
      return null;
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<Harness />);
    });

    // First playback error switches from local file to browser-compatible preview.
    await act(async () => {
      await hookApi.handleTrackPlaybackError(track);
    });
    expect(signSpy).toHaveBeenCalledTimes(1);
    expect(hookApi.playingTrack?.id ?? null).toBe("trk-1");

    // Second playback error (fallback stream also fails) must STOP instead of ping-ponging back to local.
    await act(async () => {
      await hookApi.handleTrackPlaybackError(track);
    });
    expect(hookApi.playingTrack?.id ?? null).toBeNull();
    expect(toastMock).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "Playback failed",
      variant: "destructive",
    }));
  });

  function renderHookApi() {
    const current = {} as { api: ReturnType<typeof useTrackPlayback> };
    function Harness() {
      current.api = useTrackPlayback();
      return null;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<Harness />);
    });
    return current;
  }

  const alacAndFlac: PlayableTrack = {
    id: "trk-2",
    preview_provider: "tidal",
    preview_provider_track_id: "prov-2",
    downloaded: true,
    files: [
      { id: 20, file_type: "track", extension: "m4a", codec: "ALAC" },
      { id: 21, file_type: "track", extension: "flac", codec: "FLAC" },
    ],
  };

  it("plays the FLAC copy when the browser cannot decode the ALAC one", () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const hook = renderHookApi();
    expect(hook.api.getPlaybackSrc(alacAndFlac)).toBe(api.getStreamUrl(21));
  });

  it("asks for a transcoded stream when ALAC is the only copy and the browser cannot decode it", () => {
    const alacOnly: PlayableTrack = { ...alacAndFlac, files: [alacAndFlac.files![0]] };
    const canPlayType = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const hook = renderHookApi();
    expect(new URL(hook.api.getPlaybackSrc(alacOnly)).searchParams.get("compatible")).toBe("1");
    canPlayType.mockReturnValue("probably");
    expect(hook.api.getPlaybackSrc(alacOnly)).toBe(api.getStreamUrl(20));
  });

  it("tries the other local copy before a provider preview", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    const signSpy = vi.spyOn(api, "signTrackPreviewStream").mockResolvedValue({ url: "https://preview.example/a.mp3" } as never);
    const hook = renderHookApi();
    await act(() => hook.api.toggleTrackPlayback(alacAndFlac));
    expect(hook.api.getPlaybackSrc(alacAndFlac)).toBe(api.getStreamUrl(20));

    await act(() => hook.api.handleTrackPlaybackError(alacAndFlac));
    expect(hook.api.getPlaybackSrc(alacAndFlac)).toBe(api.getStreamUrl(21));
    expect(hook.api.playingTrack?.id ?? null).toBe("trk-2");
    expect(signSpy).not.toHaveBeenCalled();

    await act(() => hook.api.toggleTrackPlayback(alacAndFlac));
    await act(() => hook.api.toggleTrackPlayback(alacAndFlac));
    expect(hook.api.getPlaybackSrc(alacAndFlac)).toBe(api.getStreamUrl(20));
    await act(() => hook.api.handleTrackPlaybackError(alacAndFlac));

    let signed!: (value: never) => void;
    signSpy.mockReturnValue(new Promise((resolve) => { signed = resolve; }));
    let recovering!: Promise<void>;
    await act(async () => { recovering = hook.api.handleTrackPlaybackError(alacAndFlac); });
    expect(hook.api.getPlaybackSrc(alacAndFlac)).not.toBe("");
    await act(async () => {
      signed({ url: "https://preview.example/a.mp3" } as never);
      await recovering;
    });
    expect(hook.api.getPlaybackSrc(alacAndFlac)).toBe("https://preview.example/a.mp3");

    await act(() => hook.api.toggleTrackPlayback(alacAndFlac));
    await act(() => hook.api.toggleTrackPlayback(alacAndFlac));
    expect(hook.api.getPlaybackSrc(alacAndFlac)).toBe(api.getStreamUrl(20));
  });

  const flacOnly: PlayableTrack = { ...alacAndFlac, files: [alacAndFlac.files![1]] };

  async function failWhileSigning(hook: { api: ReturnType<typeof useTrackPlayback> }) {
    let signed!: (value: never) => void;
    vi.spyOn(api, "signTrackPreviewStream").mockReturnValue(new Promise((resolve) => { signed = resolve; }));
    await act(() => hook.api.toggleTrackPlayback(flacOnly));
    let recovering!: Promise<void>;
    await act(async () => { recovering = hook.api.handleTrackPlaybackError(flacOnly); });
    return () => act(async () => {
      signed({ url: "https://preview.example/a.mp3" } as never);
      await recovering;
    });
  }

  it("keeps preparing the preview when Resume fails on the broken local file", async () => {
    const hook = renderHookApi();
    const finishSigning = await failWhileSigning(hook);
    await act(() => hook.api.handleTrackPlaybackError(flacOnly));
    expect(hook.api.playingTrack?.id ?? null).toBe(flacOnly.id);
    await finishSigning();
    expect(hook.api.playingTrack?.id ?? null).toBe(flacOnly.id);
    expect(hook.api.getPlaybackSrc(flacOnly)).toBe("https://preview.example/a.mp3");
  });

  it("does not restart a track that was stopped while its preview was being signed", async () => {
    const hook = renderHookApi();
    const finishSigning = await failWhileSigning(hook);
    await act(() => hook.api.toggleTrackPlayback(flacOnly));
    await finishSigning();
    expect(hook.api.playingTrack?.id ?? null).toBeNull();
  });

  it("does not take playback back from a track started while the preview was being signed", async () => {
    const hook = renderHookApi();
    const finishSigning = await failWhileSigning(hook);
    const other: PlayableTrack = { ...flacOnly, id: "trk-3", files: [{ ...flacOnly.files![0], id: 30 }] };
    await act(() => hook.api.toggleTrackPlayback(other));
    await finishSigning();
    expect(hook.api.playingTrack?.id ?? null).toBe("trk-3");
  });

  it("signs the compatible preview itself instead of waiting for an earlier request in another quality", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const answers: Array<(value: never) => void> = [];
    const signSpy = vi.spyOn(api, "signTrackPreviewStream").mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const hook = renderHookApi();
    const online: PlayableTrack = { ...flacOnly, quality: "HIRES_LOSSLESS", downloaded: false, files: [] };
    let starting!: Promise<void>;
    await act(async () => { starting = hook.api.toggleTrackPlayback(online); });
    await act(() => hook.api.toggleTrackPlayback(flacOnly));
    let recovering!: Promise<void>;
    await act(async () => { recovering = hook.api.handleTrackPlaybackError(flacOnly); });
    expect(signSpy.mock.calls.map(([, options]) => options?.quality)).toEqual(["HIRES_LOSSLESS", undefined]);
    await act(async () => {
      answers[1]({ url: "https://preview.example/compatible.mp3" } as never);
      answers[0]({ url: "https://preview.example/hires.flac" } as never);
      await Promise.all([starting, recovering]);
    });
    expect(hook.api.getPlaybackSrc(online)).toBe("https://preview.example/compatible.mp3");
  });
});
