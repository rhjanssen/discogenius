import { useCallback, useMemo, type ReactNode } from "react";
import { PlayerBar } from "@/components/shell/PlayerBar";
import { useTrackPlayback } from "@/hooks/useTrackPlayback";
import type { TrackListItem } from "@/types/track-list";
import { PlayerBarContext, PlayerContext } from "./PlayerContext";

/** The queue belongs to the track, so it only changes once that track plays. */
type QueuedTrack = TrackListItem & { queue: readonly TrackListItem[] };

/** Holds what is playing above the routes, so it plays on while pages change. */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const {
    continuePlayback,
    getPlaybackFile,
    getPlaybackHlsSrc,
    getPlaybackSrc,
    handleTrackPlaybackError,
    playingTrack,
    stopPlayback,
    toggleTrackPlayback,
  } = useTrackPlayback<QueuedTrack>();
  const playingTrackId = playingTrack?.id ?? null;

  const toggle = useCallback((trackId: string, queue: readonly TrackListItem[]) => {
    const track = queue.find((item) => item.id === trackId);
    if (track) void toggleTrackPlayback({ ...track, queue });
  }, [toggleTrackPlayback]);

  const value = useMemo(() => ({ playingTrackId, toggle }), [playingTrackId, toggle]);

  const queue = playingTrack?.queue ?? [];
  const index = queue.findIndex((track) => track.id === playingTrackId);
  const previous = index > 0 ? { ...queue[index - 1], queue } : undefined;
  const next = index >= 0 && index + 1 < queue.length ? { ...queue[index + 1], queue } : undefined;

  const playerBar = playingTrack ? (
    <PlayerBar
      track={playingTrack}
      src={getPlaybackSrc(playingTrack)}
      hlsSrc={getPlaybackHlsSrc(playingTrack)}
      file={getPlaybackFile(playingTrack) ?? undefined}
      upNext={queue.slice(index + 1)}
      onPlay={(track) => void toggleTrackPlayback({ ...track, queue })}
      onPrevious={previous && (() => void toggleTrackPlayback(previous))}
      onNext={next && (() => void toggleTrackPlayback(next))}
      onEnded={() => continuePlayback(next)}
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
