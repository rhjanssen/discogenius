import { Button, Slider, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import {
  Next24Filled,
  Next32Filled,
  Pause24Filled,
  Pause32Filled,
  Play24Filled,
  Play32Filled,
  Previous24Filled,
  Previous32Filled,
  Speaker120Regular,
  Speaker220Regular,
  SpeakerMute20Regular,
} from "@fluentui/react-icons";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { largeIcon } from "@/components/ui/largeIcon";
import type { AudioPlayback } from "@/hooks/useAudioPlayback";
import { breakpointMedia } from "@/hooks/useBreakpoint";
import { formatDurationSeconds } from "@/utils/format";

const useStyles = makeStyles({
  button: {
    flexShrink: 0,
    color: tokens.colorNeutralForeground1,
    ":hover": { color: tokens.colorNeutralForeground2BrandHover },
    ":active": { color: tokens.colorNeutralForeground2BrandPressed },
  },
  large: { minWidth: "56px", height: "56px", ...largeIcon },
  // A tint of the accent, so the symbol is what stands out.
  main: {
    ...largeIcon,
    minWidth: "64px",
    height: "64px",
    color: tokens.colorNeutralForeground1,
    backgroundColor: `color-mix(in srgb, ${tokens.colorBrandBackground} 35%, transparent)`,
    ":hover": { color: tokens.colorNeutralForeground1, backgroundColor: `color-mix(in srgb, ${tokens.colorBrandBackground} 50%, transparent)` },
    ":hover:active": { color: tokens.colorNeutralForeground1, backgroundColor: `color-mix(in srgb, ${tokens.colorBrandBackground} 25%, transparent)` },
  },
  time: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    fontVariantNumeric: "tabular-nums",
    minWidth: "36px",
    textAlign: "center",
    userSelect: "none",
    flexShrink: 0,
  },
  volume: {
    display: "flex",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalXS,
    // Volume is controlled with the hardware buttons on touch devices.
    "@media (hover: none)": { display: "none" },
  },
  volumeSlider: {
    flex: 1,
    minWidth: 0,
  },
  volumeSliderCompact: {
    flex: "0 0 auto",
    width: "68px",
    minWidth: "68px",
    [breakpointMedia.expanded]: {
      width: "96px",
      minWidth: "96px",
    },
  },
});

/** Large is the one main action of a full-screen player. */
export function PlayPauseButton({ playback: { isPlaying, toggle }, large }: { playback: Pick<AudioPlayback, "isPlaying" | "toggle">; large?: boolean }) {
  const styles = useStyles();
  return (
    <Button
      appearance="subtle"
      shape={large ? "circular" : undefined}
      aria-label={isPlaying ? "Pause playback" : "Resume playback"}
      data-testid={isPlaying ? "playback-pause" : "playback-resume"}
      className={large ? styles.main : styles.button}
      icon={large ? (isPlaying ? <Pause32Filled /> : <Play32Filled />) : (isPlaying ? <Pause24Filled /> : <Play24Filled />)}
      onClick={toggle}
    />
  );
}

export function PreviousButton({ onClick, large }: { onClick: () => void; large?: boolean }) {
  const styles = useStyles();
  return (
    <Button
      appearance="subtle"
      aria-label="Previous track"
      className={mergeClasses(styles.button, large && styles.large)}
      icon={large ? <Previous32Filled /> : <Previous24Filled />}
      onClick={onClick}
    />
  );
}

/** Disabled after the last song of the list. */
export function NextButton({ onClick, large }: { onClick?: () => void; large?: boolean }) {
  const styles = useStyles();
  return (
    <Button
      appearance="subtle"
      aria-label="Next track"
      className={mergeClasses(styles.button, large && styles.large)}
      icon={large ? <Next32Filled /> : <Next24Filled />}
      disabled={!onClick}
      onClick={onClick}
    />
  );
}

export function PlayerTime({ seconds, remaining }: { seconds: number; remaining?: boolean }) {
  const styles = useStyles();
  return <Text className={styles.time}>{remaining ? "-" : ""}{formatDurationSeconds(seconds)}</Text>;
}

export interface VolumeControlProps {
  playback: Pick<AudioPlayback, "volume" | "muted" | "setVolume" | "toggleMute">;
  className?: string;
  /** Compact fixed slider width for the bottom player bar so transport controls never crowd. */
  compact?: boolean;
}

export function VolumeControl({ playback: { volume, muted, setVolume, toggleMute }, className, compact }: VolumeControlProps) {
  const styles = useStyles();
  const volumePercent = muted ? 0 : Math.round(volume * 100);
  const isMuted = muted || volumePercent === 0;
  const tooltip = isMuted ? "Unmute" : "Mute";
  const icon = isMuted
    ? <SpeakerMute20Regular />
    : volumePercent < 50
      ? <Speaker120Regular />
      : <Speaker220Regular />;

  return (
    <div className={mergeClasses(styles.volume, className)}>
      <AppTooltip content={tooltip} relationship="label">
        <Button
          appearance="subtle"
          className={styles.button}
          icon={icon}
          aria-label="Mute"
          aria-pressed={isMuted}
          aria-keyshortcuts="M"
          onClick={toggleMute}
        />
      </AppTooltip>
      <Slider
        size="small"
        className={mergeClasses(styles.volumeSlider, compact && styles.volumeSliderCompact)}
        aria-label="Volume"
        aria-valuetext={`${volumePercent}%`}
        min={0}
        max={100}
        value={volumePercent}
        onChange={(_, data) => setVolume(data.value / 100)}
      />
    </div>
  );
}
