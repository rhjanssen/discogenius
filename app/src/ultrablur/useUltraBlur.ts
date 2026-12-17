import { useState, useEffect, useRef } from 'react';
import type { UltraBlurColors } from '@/ultrablur/colors';
import { extractUltraBlurColorsFromImage, ultrablurSourceUrl } from '@/ultrablur/extractColorsFromImage';

interface UseUltraBlurOptions {
  imageUrl?: string;
}

interface UseUltraBlurResult {
  /** `null` until a palette is extracted, and when there is no artwork or extraction fails. */
  colors: UltraBlurColors | null;
  isLoading: boolean;
  error: Error | null;
}

// Cache for extracted colors to avoid re-processing.
// Bump key prefix when extraction/bake algorithm changes so old muddy palettes
// are not reused across a hot reload of the SPA shell.
const COLOR_CACHE_VERSION = "ub8";
const colorCache = new Map<string, UltraBlurColors>();

function cacheKey(imageUrl: string): string {
  return `${COLOR_CACHE_VERSION}:${imageUrl}`;
}

/** Seed the client cache (e.g. from hero img onLoad) so ambience skips a second decode. */
export function seedUltraBlurColorCache(imageUrl: string, colors: UltraBlurColors): void {
  const key = String(imageUrl || "").trim();
  if (!key || !colors?.topLeft) return;
  colorCache.set(cacheKey(key), colors);
}

/**
 * Extract UltraBlur colours entirely in the browser (no backend round-trip).
 * Prefer seeding via setArtworkFromImage on hero onLoad (and complete-ref);
 * this hook only loads the image when only a URL is available.
 */
export function useUltraBlur({ imageUrl }: UseUltraBlurOptions = {}): UseUltraBlurResult {
  const [colors, setColors] = useState<UltraBlurColors | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const abortRef = useRef(0);

  useEffect(() => {
    const generation = ++abortRef.current;

    if (!imageUrl) {
      setColors(null);
      setIsLoading(false);
      setError(null);
      return;
    }

    // Same URL as the hero so a cache/HTTP hit is shared (no cover-250 detour).
    const loadUrl = ultrablurSourceUrl(imageUrl);

    const cached = colorCache.get(cacheKey(imageUrl)) ?? colorCache.get(cacheKey(loadUrl));
    if (cached) {
      setColors(cached);
      setIsLoading(false);
      setError(null);
      return;
    }

    setIsLoading(true);
    setError(null);

    const img = new Image();
    img.decoding = "async";
    if (!loadUrl.startsWith("data:") && !loadUrl.startsWith("blob:")) {
      img.crossOrigin = "anonymous";
    }

    const finish = (extracted: UltraBlurColors | null, err?: Error) => {
      if (abortRef.current !== generation) return;
      if (extracted) {
        colorCache.set(cacheKey(imageUrl), extracted);
        colorCache.set(cacheKey(loadUrl), extracted);
        setError(null);
      } else {
        setError(err || new Error("Failed to extract UltraBlur colors"));
      }
      setColors(extracted);
      setIsLoading(false);
    };

    img.onload = () => {
      try {
        finish(extractUltraBlurColorsFromImage(img));
      } catch (e) {
        finish(null, e as Error);
      }
    };
    img.onerror = () => finish(null, new Error("UltraBlur image failed to load"));
    img.src = loadUrl;

    return () => {
      abortRef.current += 1;
      img.onload = null;
      img.onerror = null;
    };
  }, [imageUrl]);

  return { colors, isLoading, error };
}

export function clearUltraBlurCache() {
  colorCache.clear();
}

export async function precacheUltraBlurColors(imageUrls: string[]): Promise<void> {
  await Promise.all(
    imageUrls
      .filter((url) => url && !colorCache.has(cacheKey(url)))
      .map(
        (url) =>
          new Promise<void>((resolve) => {
            const loadUrl = ultrablurSourceUrl(url);
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => {
              const extracted = extractUltraBlurColorsFromImage(img);
              if (extracted) {
                colorCache.set(cacheKey(url), extracted);
                colorCache.set(cacheKey(loadUrl), extracted);
              }
              resolve();
            };
            img.onerror = () => resolve();
            img.src = loadUrl;
          }),
      ),
  );
}
