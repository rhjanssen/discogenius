import { makeStyles, tokens } from "@fluentui/react-components";
import { PlayPauseButton, PlayerTime } from "@/components/ui/PlayerControls";
import { SeekBar } from "@/components/ui/SeekBar";
import { useAudioPlayback, type AudioPlaybackOptions } from "@/hooks/useAudioPlayback";

const useStyles = makeStyles({
  root: { display: "flex", alignItems: "center", gap: tokens.spacingHorizontalS, width: "100%", minWidth: 0 },
});

/** One file with its own controls, such as in the track details. */
export function AudioPlayer(options: AudioPlaybackOptions) {
  const styles = useStyles();
  const { audioRef, ...playback } = useAudioPlayback(options);
  return (
    <div className={styles.root}>
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- The player of what is in the queue shows the lyrics. */}
      <audio ref={audioRef} preload="metadata" aria-hidden="true" tabIndex={-1} />
      <PlayPauseButton playback={playback} />
      <PlayerTime seconds={playback.currentTime} />
      <SeekBar playback={playback} source={options.src} />
      <PlayerTime seconds={playback.duration} />
    </div>
  );
}
