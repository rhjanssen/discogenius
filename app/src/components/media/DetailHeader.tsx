import type { ImgHTMLAttributes, ReactNode } from "react";
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Info24Regular } from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { onArtworkControlStyles } from "@/theme/materials";
import { materialTokens } from "@/theme/theme";
import { detailArtSizeStyles } from "./detailStyles";

const useStyles = makeStyles({
  root: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: tokens.spacingVerticalL,
    paddingBottom: tokens.spacingVerticalS,
    textAlign: "center",
    "@media (min-width: 768px)": {
      flexDirection: "row",
      alignItems: "stretch",
      gap: tokens.spacingHorizontalXXL,
      textAlign: "left",
    },
  },
  info: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: tokens.spacingVerticalS,
    width: "100%",
    minWidth: 0,
    "@media (min-width: 768px)": {
      flex: 1,
      alignItems: "flex-start",
    },
  },
  // The title starts at the top of the artwork and the actions end at its bottom.
  spread: {
    "@media (min-width: 768px)": { "& > :last-child": { marginTop: "auto" } },
  },
  centered: {
    "@media (min-width: 768px)": { justifyContent: "center" },
  },
});

const useArtworkStyles = makeStyles({
  root: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderRadius: tokens.borderRadiusLarge,
    boxShadow: tokens.shadow28,
    backgroundColor: materialTokens.fillCard,
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeHero900,
    ...detailArtSizeStyles,
  },
  circle: { borderRadius: tokens.borderRadiusCircular },
  image: { width: "100%", height: "100%", objectFit: "cover" },
  infoButton: {
    position: "absolute",
    right: tokens.spacingHorizontalS,
    bottom: tokens.spacingVerticalS,
    width: "36px",
    height: "36px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    border: `1px solid ${tokens.colorNeutralStrokeOnBrand2}`,
    borderRadius: tokens.borderRadiusCircular,
    ...onArtworkControlStyles,
    "&:focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
    },
    "@media (forced-colors: active)": {
      color: "ButtonText",
      backgroundColor: "ButtonFace",
      border: "1px solid ButtonText",
    },
  },
});

export interface DetailArtworkProps {
  /** Null shows the fallback. */
  image: ImgHTMLAttributes<HTMLImageElement> | null;
  fallback: ReactNode;
  circle?: boolean;
  /** Opens the details of the artwork file; leave out when there is none. */
  onInfo?: () => void;
  infoLabel?: string;
}

export function DetailArtwork({ image, fallback, circle = false, onInfo, infoLabel }: DetailArtworkProps) {
  const styles = useArtworkStyles();
  return (
    <div className={mergeClasses(styles.root, circle && styles.circle)}>
      {image ? <img {...image} alt="" className={styles.image} /> : fallback}
      {onInfo ? (
        <AppTooltip content="Artwork info" relationship="description">
          <button
            type="button"
            className={styles.infoButton}
            onClick={onInfo}
            aria-label={infoLabel}
          >
            <Info24Regular />
          </button>
        </AppTooltip>
      ) : null}
    </div>
  );
}

/** Artwork beside the title, facts and actions of an artist or album. */
export function DetailHeader({ artwork, centered = false, children }: {
  artwork: ReactNode;
  /** Beside the middle of the artwork, as suits a round portrait. */
  centered?: boolean;
  children: ReactNode;
}) {
  const styles = useStyles();
  return (
    <div className={styles.root}>
      {artwork}
      <div className={mergeClasses(styles.info, centered ? styles.centered : styles.spread)}>{children}</div>
    </div>
  );
}
