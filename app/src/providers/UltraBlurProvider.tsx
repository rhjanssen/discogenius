import { useState, useMemo, ReactNode, useCallback, useEffect, useRef } from 'react';
import type { UltraBlurColors } from '@/ultrablur/colors';
import { useUltraBlur, seedUltraBlurColorCache } from '@/ultrablur/useUltraBlur';
import { extractUltraBlurColorsFromImage, ultrablurSourceUrl } from '@/ultrablur/extractColorsFromImage';
import { useTheme } from '@/providers/themeContext';
import { UltraBlurContext, type UltraBlurContextValue } from '@/providers/UltraBlurContext';

interface UltraBlurProviderProps {
  children: ReactNode;
}

/**
 * Global UltraBlur state. Only artwork pages show it: they claim the ambience
 * while mounted (`claimAmbience`); with no claim the palette is `null` and the
 * shell shows the neutral base.
 */
export function UltraBlurProvider({ children }: UltraBlurProviderProps) {
  const { setBrandKeyColor } = useTheme();
  const [claims, setClaims] = useState(0);
  const [artworkUrl, setArtworkUrl] = useState<string | undefined>(undefined);
  // Hero onLoad can seed a palette for the same URL while useUltraBlur is still
  // loading cover-250 (or holding the previous page). Prefer the hero sample so
  // video thumbnails don't keep an artist/album blue ambience.
  const [heroOverride, setHeroOverride] = useState<{ url: string; colors: UltraBlurColors } | null>(null);

  const { colors: extractedColors, isLoading } = useUltraBlur({ imageUrl: artworkUrl });

  // Artist → album unmounts one claimant and mounts the next in the same
  // commit, so `claims` never renders as 0 there and the artist palette holds
  // until the album's is ready. Leaving for a neutral page drops the artwork,
  // so the next artwork page starts from the neutral base, not a stale palette,
  // and gives the accent back to the logo colour.
  // Only on a drop to 0: on mount this effect runs after the page's own claim.
  const previousClaimsRef = useRef(claims);
  useEffect(() => {
    const released = previousClaimsRef.current > 0 && claims === 0;
    previousClaimsRef.current = claims;
    if (!released) return;
    setArtworkUrl(undefined);
    setHeroOverride(null);
    setBrandKeyColor(null);
  }, [claims, setBrandKeyColor]);

  const heldColorsRef = useRef<UltraBlurColors | null>(null);
  const colors = useMemo(() => {
    let next: UltraBlurColors | null;
    if (claims === 0 || !artworkUrl) next = null;
    else if (heroOverride && heroOverride.url === artworkUrl) next = heroOverride.colors;
    else if (isLoading) next = heldColorsRef.current;
    else next = extractedColors;
    heldColorsRef.current = next;
    return next;
  }, [claims, artworkUrl, extractedColors, heroOverride, isLoading]);

  const claimAmbience = useCallback(() => {
    setClaims((count) => count + 1);
    return () => setClaims((count) => count - 1);
  }, []);

  const setArtwork = useCallback((url?: string) => {
    setHeroOverride((prev) => (prev && prev.url === url ? prev : null));
    setArtworkUrl(url);
  }, []);

  const setArtworkFromImage = useCallback((url: string, image: HTMLImageElement) => {
    const normalized = String(url || "").trim();
    if (!normalized) return;

    const applyExtracted = (extracted: UltraBlurColors | null) => {
      if (!extracted) return false;
      seedUltraBlurColorCache(normalized, extracted);
      seedUltraBlurColorCache(ultrablurSourceUrl(normalized), extracted);
      setHeroOverride({ url: normalized, colors: extracted });
      return true;
    };

    if (!applyExtracted(extractUltraBlurColorsFromImage(image))) {
      // Hero may have loaded without CORS (tainted canvas). Reload once with
      // crossOrigin so we still seed immediately instead of waiting on a
      // separate useUltraBlur fetch / media-cover resolve.
      const reload = new Image();
      reload.crossOrigin = "anonymous";
      reload.decoding = "async";
      reload.onload = () => {
        applyExtracted(extractUltraBlurColorsFromImage(reload));
      };
      reload.src = normalized;
    }
    setArtworkUrl(normalized);
  }, []);

  const value: UltraBlurContextValue = {
    colors,
    artworkUrl,
    claimAmbience,
    setArtwork,
    setArtworkFromImage,
    isLoading,
  };

  return (
    <UltraBlurContext.Provider value={value}>
      {children}
    </UltraBlurContext.Provider>
  );
}
