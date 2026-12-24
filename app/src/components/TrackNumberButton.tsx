import type { ReactNode } from "react";
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Play24Filled, Stop24Filled, Stop24Regular, bundleIcon } from "@fluentui/react-icons";

const Stop24 = bundleIcon(Stop24Filled, Stop24Regular);

const useStyles = makeStyles({
  numberButton: {
    position: "relative",
    width: "32px",
    height: "32px",
    padding: 0,
    border: 0,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground3,
    cursor: "default",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    ":enabled": {
      cursor: "pointer",
    },
    ":enabled:hover": {
      backgroundColor: tokens.colorNeutralBackground1Hover,
      color: tokens.colorNeutralForeground1,
      "& [data-track-number]": {
        opacity: 0,
      },
      "& [data-track-play]": {
        opacity: 1,
      },
    },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
      "& [data-track-number]": {
        opacity: 0,
      },
      "& [data-track-play]": {
        opacity: 1,
      },
    },
  },
  numberText: {
    transitionProperty: "opacity",
    transitionDuration: tokens.durationFaster,
    transitionTimingFunction: tokens.curveEasyEase,
  },
  // While the row is playing the stop overlay owns the cell; the underlying
  // track number must not shine through the icon.
  numberButtonPlaying: {
    "& [data-track-number]": {
      opacity: 0,
    },
  },
  playOverlay: {
    position: "absolute",
    inset: 0,
    opacity: 0,
    pointerEvents: "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    transitionProperty: "opacity",
    transitionDuration: tokens.durationFaster,
    transitionTimingFunction: tokens.curveEasyEase,
  },
  playOverlayActive: {
    opacity: 1,
  },
  // No display override here: the stop icon is a bundleIcon pair, and forcing
  // `display` would reveal both the filled and the regular variant at once.
  playIcon: { fontSize: "20px" },
});

/** A track's number in a list, which turns into play or stop. Without `onPlay` it is only the number. */
export function TrackNumberButton({ playing, onPlay, children }: { playing: boolean; onPlay?: () => void; children: ReactNode }) {
  const styles = useStyles();
  return (
    <button
      type="button"
      className={mergeClasses(styles.numberButton, playing && styles.numberButtonPlaying)}
      disabled={!onPlay}
      aria-label={onPlay ? (playing ? "Stop track" : "Play track") : undefined}
      onClick={(event) => {
        event.stopPropagation();
        onPlay?.();
      }}
    >
      <span className={styles.numberText} data-track-number>{children}</span>
      {onPlay ? (
        <span className={mergeClasses(styles.playOverlay, playing && styles.playOverlayActive)} data-track-play>
          {playing ? <Stop24 className={styles.playIcon} /> : <Play24Filled className={styles.playIcon} />}
        </span>
      ) : null}
    </button>
  );
}
