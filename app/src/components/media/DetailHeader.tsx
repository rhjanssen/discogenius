import { useState, type ImgHTMLAttributes, type ReactNode } from "react";
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Info24Regular } from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { onArtworkControlStyles } from "@/theme/materials";

/** Artwork size of a detail page, shared with its loading skeleton. */
export const detailArtSizeStyles = {
  width: "180px",
  height: "180px",
  flexShrink: 0,
  "@media (min-width: 768px)": { width: "220px", height: "220px" },
} as const;

const photoHeight = "clamp(240px, 44vh, 560px)";

const useStyles = makeStyles({
  // Fills the content layer from edge to edge and dissolves into UltraBlur,
  // which takes its colours from the same photo.
  photo: {
    position: "absolute",
    zIndex: -1,
    top: 0,
    left: 0,
    width: "100%",
    height: photoHeight,
    objectFit: "cover",
    objectPosition: "50% 12%",
    borderTopLeftRadius: "inherit",
    // The steps keep the text on it at 4.5:1 for a white and for a black photo.
    maskImage: "linear-gradient(to bottom, #000 25%, rgba(0, 0, 0, 0.3) 50%, rgba(0, 0, 0, 0.12) 68%, transparent)",
    opacity: 0,
    transitionProperty: "opacity",
    transitionDuration: tokens.durationSlower,
    transitionTimingFunction: tokens.curveEasyEase,
    pointerEvents: "none",
    "@media (prefers-reduced-motion: reduce)": { transitionDuration: "0.01ms" },
  },
  photoLoaded: { opacity: 1 },
  // A long biography grows downward, never up over the clear part of the photo.
  belowPhoto: {
    boxSizing: "border-box",
    minHeight: photoHeight,
    paddingTop: `calc(${photoHeight} * 0.45)`,
    justifyContent: "flex-end",
  },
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

/**
 * Artwork beside the title, facts and actions of an artist or album. A wide
 * photo takes the place of the artwork: it runs behind the title.
 */
export function DetailHeader({ artwork, photo, children }: {
  artwork: ReactNode;
  photo?: ImgHTMLAttributes<HTMLImageElement> | null;
  children: ReactNode;
}) {
  const styles = useStyles();
  const [loadedPhoto, setLoadedPhoto] = useState<string>();
  return (
    <div className={mergeClasses(styles.root, photo ? styles.belowPhoto : undefined)}>
      {photo ? (
        <img
          {...photo}
          alt=""
          className={mergeClasses(styles.photo, loadedPhoto === photo.src && styles.photoLoaded)}
          onLoad={(event) => {
            setLoadedPhoto(photo.src);
            photo.onLoad?.(event);
          }}
        />
      ) : artwork}
      <div className={styles.info}>{children}</div>
    </div>
  );
}
