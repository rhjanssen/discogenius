import { useMediaQuery } from "@/hooks/useMediaQuery";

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

export function useBreakpoint(): Breakpoint {
  const belowMedium = useMediaQuery(`not all and ${mediumQuery}`);
  const belowExpanded = useMediaQuery(`not all and ${expandedQuery}`);
  if (belowMedium) return "compact";
  return belowExpanded ? "medium" : "expanded";
}
