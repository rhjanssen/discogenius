import { useEffect, useMemo, useRef, useState } from "react";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { renderUltraBlurDataUrl } from "@/ultrablur/renderUltraBlurBitmap";

/** Fluent `durationSlower` (spec: 300–400 ms); the cleanup timer needs it as a number. */
export const ULTRABLUR_FADE_MS = 400;

export interface UltraBlurLayer {
  id: number;
  url: string;
  visible: boolean;
}

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/**
 * Crossfade state for the UltraBlur base. A new palette fades in over the
 * current one, which stays opaque beneath it, so nothing else is ever shown in
 * between. Without a palette the last one fades out and leaves the plain base.
 * The first one is there from the first paint, and under reduced motion every
 * swap is instant.
 */
export function useUltraBlurLayers(colors: UltraBlurColors | null, isDarkMode: boolean): UltraBlurLayer[] {
  const timersRef = useRef(new Set<number>());

  const imageUrl = useMemo(
    () => (colors ? renderUltraBlurDataUrl(colors, isDarkMode) : null),
    [colors, isDarkMode],
  );
  const [layers, setLayers] = useState<UltraBlurLayer[]>(() => (imageUrl ? [{ id: 0, url: imageUrl, visible: true }] : []));
  const shownUrlRef = useRef(imageUrl);
  const nextIdRef = useRef(0);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (shownUrlRef.current === imageUrl) return;
    shownUrlRef.current = imageUrl;
    const later = (fn: () => void, ms: number) => {
      const timer = window.setTimeout(() => {
        timersRef.current.delete(timer);
        fn();
      }, ms);
      timersRef.current.add(timer);
    };
    const id = ++nextIdRef.current;

    if (prefersReducedMotion()) {
      setLayers(imageUrl ? [{ id, url: imageUrl, visible: true }] : []);
      return;
    }

    if (!imageUrl) {
      setLayers((prev) => prev.map((layer) => ({ ...layer, visible: false })));
      later(() => setLayers((prev) => prev.filter((layer) => layer.id >= id)), ULTRABLUR_FADE_MS + 50);
      return;
    }

    setLayers((prev) => [...prev, { id, url: imageUrl, visible: false }]);
    // Paint the new layer at opacity 0 first, or the browser skips the transition.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        setLayers((prev) => prev.map((layer) => (layer.id === id ? { ...layer, visible: true } : layer)));
      });
    });
    later(() => setLayers((prev) => prev.filter((layer) => layer.id >= id)), ULTRABLUR_FADE_MS + 50);
    return () => cancelAnimationFrame(frame);
  }, [imageUrl]);

  return layers;
}
