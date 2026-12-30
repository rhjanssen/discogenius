import { useState, useMemo, ReactNode, useCallback, useEffect, useRef } from 'react';
import type { UltraBlurColors } from '@/ultrablur/colors';
import { useUltraBlur, seedUltraBlurColorCache } from '@/ultrablur/useUltraBlur';
import { extractUltraBlurColorsFromImage, ultrablurSourceUrl } from '@/ultrablur/extractColorsFromImage';
import { useTheme } from '@/providers/themeContext';
import { useUltraBlurLayers } from '@/ultrablur/useUltraBlurLayers';
import { UltraBlurContext, type UltraBlurContextValue } from '@/providers/UltraBlurContext';

interface UltraBlurProviderProps {
  children: ReactNode;
}

/**
 * The artwork palette. Artwork pages claim the ambience while mounted
 * (`claimAmbience`). Without one it is that of what is playing, or `null`: then
 * the shell shows its plain base. Which of the two apply is a setting.
 */
export function UltraBlurProvider({ children }: UltraBlurProviderProps) {
  const { artworkColors, isDarkMode, setBrandKeyColor } = useTheme();
  const [claims, setClaims] = useState(0);
  const [artworkUrl, setArtworkUrl] = useState<string | undefined>(undefined);
  const [playingUrl, setPlayingArtwork] = useState<string | undefined>(undefined);
  const pageUrl = artworkColors === "both" || artworkColors === "page" ? claims > 0 && artworkUrl : undefined;
  const shownUrl = pageUrl || (artworkColors === "both" || artworkColors === "playing" ? playingUrl : undefined);
  // Hero onLoad can seed a palette for the same URL while useUltraBlur is still
  // loading cover-250 (or holding the previous page). Prefer the hero sample so
  // video thumbnails don't keep an artist/album blue ambience.
  const [heroOverride, setHeroOverride] = useState<{ url: string; colors: UltraBlurColors } | null>(null);

  const { colors: extractedColors, isLoading } = useUltraBlur({ imageUrl: shownUrl });

  // Artist → album unmounts one claimant and mounts the next in the same
  // commit, so `claims` never renders as 0 there and the artist palette holds
  // until the album's is ready. Leaving for another page drops the artwork,
  // so the next artwork page starts from the plain base, not a stale palette.
  // Only on a drop to 0: on mount this effect runs after the page's own claim.
  const previousClaimsRef = useRef(claims);
  useEffect(() => {
    const released = previousClaimsRef.current > 0 && claims === 0;
    previousClaimsRef.current = claims;
    if (!released) return;
    setArtworkUrl(undefined);
    setHeroOverride(null);
  }, [claims]);

  const heldColorsRef = useRef<UltraBlurColors | null>(null);
  const colors = useMemo(() => {
    let next: UltraBlurColors | null;
    if (!shownUrl) next = null;
    else if (heroOverride && heroOverride.url === shownUrl) next = heroOverride.colors;
    else if (isLoading) next = heldColorsRef.current;
    else next = extractedColors;
    heldColorsRef.current = next;
    return next;
  }, [shownUrl, extractedColors, heroOverride, isLoading]);

  // The accent comes from the same palette as the background, whoever chose it.
  const accent = colors?.accent ?? null;
  useEffect(() => setBrandKeyColor(accent), [accent, setBrandKeyColor]);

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

  const layers = useUltraBlurLayers(colors, isDarkMode);

  const value: UltraBlurContextValue = {
    colors,
    layers,
    artworkUrl,
    claimAmbience,
    setArtwork,
    setArtworkFromImage,
    setPlayingArtwork,
    isLoading,
  };

  return (
    <UltraBlurContext.Provider value={value}>
      {children}
    </UltraBlurContext.Provider>
  );
}
