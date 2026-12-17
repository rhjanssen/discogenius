import { useEffect, useMemo } from "react";
import { dominantUltraBlurColor } from "@/providers/DynamicBrandProvider";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { useTheme } from "@/providers/themeContext";

interface UseArtworkBrandColorOptions {
  /**
   * Cover URL for ambience.
   * - string: apply this artwork
   * - null: page resolved and has no cover — fade to the neutral base
   * - undefined: still loading — hold the previous artwork page's UltraBlur (no neutral dip)
   */
  artworkUrl?: string | null;
  brandKeyColor?: string | null;
  deriveBrandFromArtwork?: boolean;
}

/**
 * For artwork pages (artist, album, video): claims the UltraBlur ambience while
 * mounted and drives it and the brand colour from the page's artwork.
 */
export function useArtworkBrandColor({
  artworkUrl,
  brandKeyColor,
  deriveBrandFromArtwork = false,
}: UseArtworkBrandColorOptions): string | null {
  const { claimAmbience, setArtwork, colors } = useUltraBlurContext();
  const { setBrandKeyColor } = useTheme();

  useEffect(() => claimAmbience(), [claimAmbience]);

  useEffect(() => {
    if (artworkUrl) {
      setArtwork(artworkUrl);
      return;
    }
    if (artworkUrl === null) {
      setArtwork(undefined);
    }
  }, [artworkUrl, setArtwork]);

  const resolvedBrandColor = useMemo(() => {
    if (brandKeyColor) {
      return brandKeyColor;
    }

    if (deriveBrandFromArtwork && artworkUrl && colors) {
      return dominantUltraBlurColor(colors);
    }

    return null;
  }, [artworkUrl, brandKeyColor, colors, deriveBrandFromArtwork]);

  useEffect(() => {
    if (artworkUrl === undefined) {
      return;
    }
    setBrandKeyColor(resolvedBrandColor);
  }, [artworkUrl, resolvedBrandColor, setBrandKeyColor]);

  return resolvedBrandColor;
}
