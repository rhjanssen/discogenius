import type { UltraBlurLayer } from "@/ultrablur/useUltraBlurLayers";
import { createContext, useContext } from "react";
import type { UltraBlurColors } from "@/ultrablur/colors";

export interface UltraBlurContextValue {
  /** Artwork palette, or `null` where there is none (another page, no artwork, switched off, or extraction failed). */
  colors: UltraBlurColors | null;
  /** Optional artwork URL for blurred background layer */
  artworkUrl?: string;
  /** An artwork page claims the ambience while mounted; returns the release. */
  claimAmbience: () => () => void;
  /** Set the current artwork (triggers color extraction; uses cache when seeded) */
  setArtwork: (url?: string) => void;
  /**
   * Prefer on detail heroes: one-shot client extract from the painted image so
   * ultrablur switches with the cover (no backend /colors round-trip).
   */
  setArtworkFromImage: (url: string, image: HTMLImageElement) => void;
  /** The cover of what is playing: for pages without artwork, if the user wants that. */
  setPlayingArtwork: (url?: string) => void;
  /** What the base shows now: one bitmap, or two while they crossfade. */
  layers: UltraBlurLayer[];
  /** Loading state for color extraction */
  isLoading: boolean;
}

export const UltraBlurContext = createContext<UltraBlurContextValue | undefined>(undefined);

export function useUltraBlurContext() {
  const context = useContext(UltraBlurContext);

  if (context === undefined) {
    throw new Error("useUltraBlurContext must be used within UltraBlurProvider");
  }

  return context;
}
