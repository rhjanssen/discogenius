import { useSyncExternalStore } from "react";

/** WinUI NavigationView thresholds: LeftMinimal < 641 px ≤ LeftCompact < 1008 px ≤ Left. */
export type Breakpoint = "compact" | "medium" | "expanded";

export const MEDIUM_MIN_WIDTH = 641;
export const EXPANDED_MIN_WIDTH = 1008;

const mediumQuery = `(min-width: ${MEDIUM_MIN_WIDTH}px)`;
const expandedQuery = `(min-width: ${EXPANDED_MIN_WIDTH}px)`;

/** Griffel media-query keys for the same thresholds. */
export const breakpointMedia = {
  medium: `@media ${mediumQuery}`,
  expanded: `@media ${expandedQuery}`,
  compactOnly: `@media (max-width: ${MEDIUM_MIN_WIDTH - 1}px)`,
} as const;

function readBreakpoint(): Breakpoint {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "expanded";
  if (window.matchMedia(expandedQuery).matches) return "expanded";
  if (window.matchMedia(mediumQuery).matches) return "medium";
  return "compact";
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const lists = [window.matchMedia(mediumQuery), window.matchMedia(expandedQuery)];
  for (const list of lists) list.addEventListener("change", onChange);
  return () => {
    for (const list of lists) list.removeEventListener("change", onChange);
  };
}

export function useBreakpoint(): Breakpoint {
  return useSyncExternalStore(subscribe, readBreakpoint, () => "expanded");
}
