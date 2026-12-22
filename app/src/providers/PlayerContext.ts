import { createContext, useContext, type ReactNode } from "react";
import type { TrackListItem } from "@/types/track-list";

export interface PlayerContextValue {
  playingTrackId: string | null;
  /** Plays a track of `queue` and goes on from there; stops it when it is already playing. */
  toggle: (trackId: string, queue: readonly TrackListItem[]) => void;
}

export const PlayerContext = createContext<PlayerContextValue | undefined>(undefined);

/** The bar to show, or null when nothing plays. */
export const PlayerBarContext = createContext<ReactNode>(null);

export function usePlayer(): PlayerContextValue {
  const context = useContext(PlayerContext);
  if (!context) throw new Error("usePlayer must be used within PlayerProvider");
  return context;
}
