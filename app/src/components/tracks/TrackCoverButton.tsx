import { useState } from "react";
import { Avatar, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { MusicNote220Regular, Play24Filled, Stop24Filled, Stop24Regular, bundleIcon } from "@fluentui/react-icons";
import { useDataGridCellStyles } from "@/components/DataGrid";
import { mediaCoverProxySrc } from "@/utils/artwork";

const Stop24 = bundleIcon(Stop24Filled, Stop24Regular);

const useStyles = makeStyles({
  button: {
    position: "relative",
    width: "40px",
    height: "40px",
    padding: 0,
    border: 0,
    borderRadius: tokens.borderRadiusSmall,
    overflow: "hidden",
    backgroundColor: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForegroundStaticInverted,
    cursor: "pointer",
    display: "block",
    ":disabled": {
      cursor: "default",
    },
    ":hover": {
      "& [data-cover-play]": {
        opacity: 1,
      },
      "& [data-cover-image]": {
        filter: "brightness(0.62)",
      },
    },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
      "& [data-cover-play]": {
        opacity: 1,
      },
    },
  },
  fallback: {
    width: "40px",
    height: "40px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  overlay: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.48)",
    color: tokens.colorNeutralForegroundStaticInverted,
    opacity: 0,
    transitionProperty: "opacity",
    transitionDuration: tokens.durationFaster,
    transitionTimingFunction: tokens.curveEasyEase,
  },
  overlayActive: {
    opacity: 1,
  },
  // No display override here: these icons are bundleIcon pairs, and forcing
  // `display` would reveal BOTH the filled and regular variants at once.
  playIcon: {
    fontSize: "20px",
  },
});

/** A track's album cover in a list, with play or stop over it. Without `onPlay` it is only the cover. */
export function TrackCoverButton({ cover, playing, onPlay }: { cover: string | null | undefined; playing: boolean; onPlay?: () => void }) {
  const styles = useStyles();
  const dgCell = useDataGridCellStyles();
  const [failed, setFailed] = useState<string | null>(null);
  const src = mediaCoverProxySrc({ cover }, 250);
  return (
    <button
      type="button"
      className={styles.button}
      aria-label={onPlay ? (playing ? "Stop track" : "Play track") : undefined}
      disabled={!onPlay}
      onClick={(event) => {
        event.stopPropagation();
        onPlay?.();
      }}
    >
      {src && src !== failed ? (
        <img src={src} alt="" loading="lazy" className={dgCell.thumbnailSquare} data-cover-image onError={() => setFailed(src)} />
      ) : (
        <span className={styles.fallback}><Avatar icon={<MusicNote220Regular />} shape="square" size={40} /></span>
      )}
      {onPlay ? (
        <span className={mergeClasses(styles.overlay, playing && styles.overlayActive)} data-cover-play>
          {playing ? <Stop24 className={styles.playIcon} /> : <Play24Filled className={styles.playIcon} />}
        </span>
      ) : null}
    </button>
  );
}
