import { useEffect } from "react";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";

/**
 * For artwork pages (artist, album, video, playlist): gives the app the colours
 * of this artwork while the page is open. `null` is a page without a cover, for
 * the plain base. `undefined` is still loading: the previous artwork stays.
 */
export function useArtworkAmbience(artworkUrl: string | null | undefined): void {
  const { claimAmbience, setArtwork } = useUltraBlurContext();

  useEffect(() => claimAmbience(), [claimAmbience]);

  useEffect(() => {
    if (artworkUrl !== undefined) setArtwork(artworkUrl || undefined);
  }, [artworkUrl, setArtwork]);
}
