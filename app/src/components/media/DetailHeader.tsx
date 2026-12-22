import type { ImgHTMLAttributes, ReactNode } from "react";
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Info24Regular } from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";

/** Artwork size of a detail page, shared with its loading skeleton. */
export const detailArtSizeStyles = {
  width: "180px",
  height: "180px",
  flexShrink: 0,
  "@media (min-width: 768px)": { width: "220px", height: "220px" },
} as const;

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
      alignItems: "flex-end",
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
    backgroundColor: tokens.colorNeutralBackgroundAlpha2,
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
    color: "white",
    backgroundColor: "rgba(0, 0, 0, 0.45)",
    border: `1px solid ${tokens.colorNeutralStrokeOnBrand2}`,
    borderRadius: tokens.borderRadiusCircular,
    cursor: "pointer",
    "&:hover": { backgroundColor: "rgba(0, 0, 0, 0.6)" },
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
  infoButtonCentered: { right: "50%", transform: "translateX(50%)" },
});

export interface DetailArtworkProps {
  /** Null shows the fallback. */
  image: ImgHTMLAttributes<HTMLImageElement> | null;
  fallback: ReactNode;
  circle?: boolean;
  /** Opens the details of the artwork file; leave out when there is none. */
  onInfo?: () => void;
  infoLabel: string;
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
            className={mergeClasses(styles.infoButton, circle && styles.infoButtonCentered)}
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
export function DetailHeader({ artwork, children }: { artwork: ReactNode; children: ReactNode }) {
  const styles = useStyles();
  return (
    <div className={styles.root}>
      {artwork}
      <div className={styles.info}>{children}</div>
    </div>
  );
}
