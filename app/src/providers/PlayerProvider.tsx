import { useCallback, useMemo, useState, type ReactNode } from "react";
import { PlayerBar } from "@/components/shell/PlayerBar";
import { useTrackPlayback } from "@/hooks/useTrackPlayback";
import type { TrackListItem } from "@/types/track-list";
import { PlayerBarContext, PlayerContext } from "./PlayerContext";

/** Holds what is playing above the routes, so it plays on while pages change. */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const {
    getPlaybackHlsSrc,
    getPlaybackSrc,
    handleTrackPlaybackError,
    playingTrack,
    stopPlayback,
    toggleTrackPlayback,
  } = useTrackPlayback<TrackListItem>();
  const [queue, setQueue] = useState<readonly TrackListItem[]>([]);
  const playingTrackId = playingTrack?.id ?? null;

  const toggle = useCallback((trackId: string, nextQueue: readonly TrackListItem[]) => {
    const track = nextQueue.find((item) => item.id === trackId);
    if (!track) return;
    setQueue(nextQueue);
    void toggleTrackPlayback(track);
  }, [toggleTrackPlayback]);

  const value = useMemo(() => ({ playingTrackId, toggle }), [playingTrackId, toggle]);

  const index = queue.findIndex((track) => track.id === playingTrackId);
  const previous = index > 0 ? queue[index - 1] : undefined;
  const next = index >= 0 ? queue[index + 1] : undefined;

  const playerBar = playingTrack ? (
    <PlayerBar
      track={playingTrack}
      src={getPlaybackSrc(playingTrack)}
      hlsSrc={getPlaybackHlsSrc(playingTrack)}
      onPrevious={previous && (() => void toggleTrackPlayback(previous))}
      onNext={next && (() => void toggleTrackPlayback(next))}
      onEnded={() => (next ? void toggleTrackPlayback(next) : stopPlayback())}
      onPlaybackError={() => void handleTrackPlaybackError(playingTrack)}
      onClose={stopPlayback}
    />
  ) : null;

  return (
    <PlayerContext.Provider value={value}>
      <PlayerBarContext.Provider value={playerBar}>{children}</PlayerBarContext.Provider>
    </PlayerContext.Provider>
  );
}
