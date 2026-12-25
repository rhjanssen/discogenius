import { tokens } from "@fluentui/react-components";

/** Layout writes the measured app-bar height here for sticky page chrome. */
export const appBarHeightCssVariable = "--dg-app-bar-height";

/** The player bar writes its measured height here; absent while nothing plays. */
export const playerHeightCssVariable = "--dg-player-height";

/** Layout writes the page's side margin here, for rows that run to the page's edge. */
export const pageMarginCssVariable = "--dg-page-margin";

/** Layout owns page-top spacing. Desktop uses Fluent's large spacing token so
 * page content is visually separated from the elevated app bar. */
export const pageInsetTop = tokens.spacingVerticalS;
export const pageInsetTopDesktop = tokens.spacingVerticalL;

export const collectionActionSurfacePadding = `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`;
export const collectionRowPadding = tokens.spacingHorizontalM;

/** Text read by screen readers but not drawn. */
export const visuallyHiddenStyle = {
  position: "absolute",
  width: "1px",
  height: "1px",
  padding: 0,
  margin: "-1px",
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;
