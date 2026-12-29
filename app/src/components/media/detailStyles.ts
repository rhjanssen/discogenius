import { makeStyles, tokens } from "@fluentui/react-components";

/** Artwork size of a detail page, shared with its loading skeleton. */
export const detailArtSizeStyles = {
  width: "180px",
  height: "180px",
  flexShrink: 0,
  "@media (min-width: 768px)": { width: "220px", height: "220px" },
} as const;

const useDetailActionStyles = makeStyles({
  button: {
    borderRadius: tokens.borderRadiusXLarge,
    flexDirection: "column",
    justifyContent: "flex-start",
    gap: tokens.spacingVerticalXXS,
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalXS}`,
    fontSize: tokens.fontSizeBase100,
    lineHeight: tokens.lineHeightBase100,
    whiteSpace: "normal",
    overflowWrap: "anywhere",
    "& .fui-Button__icon": { marginRight: 0 },
    "@media (min-width: 768px)": {
      flexDirection: "row",
      justifyContent: "center",
      gap: tokens.spacingHorizontalSNudge,
      padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
      fontSize: tokens.fontSizeBase300,
      lineHeight: tokens.lineHeightBase300,
      whiteSpace: "nowrap",
      overflowWrap: "normal",
    },
  },
});

/** The look of a button in a detail action row, for an action with its own `control`. */
export const useDetailActionButtonClass = () => useDetailActionStyles().button;
