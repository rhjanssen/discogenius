import { useEffect, useRef } from "react";
import { Button, Spinner, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/services/api";
import type { TrackListItem } from "@/types/track-list";
import { formatDurationSeconds } from "@/utils/format";

const UP_NEXT_SHOWN = 50;

const useStyles = makeStyles({
  message: { display: "flex", alignItems: "center", justifyContent: "center", minHeight: "120px", color: tokens.colorNeutralForeground2 },
  lyrics: { display: "flex", flexDirection: "column", alignItems: "center", rowGap: tokens.spacingVerticalXS, textAlign: "center" },
  // Room for the first and the last line to stand in the middle.
  timed: { paddingTop: "min(22vh, 180px)", paddingBottom: "min(22vh, 180px)" },
  line: { fontSize: tokens.fontSizeBase500, lineHeight: tokens.lineHeightBase500, fontWeight: tokens.fontWeightSemibold },
  waiting: { color: tokens.colorNeutralForeground3 },
  list: { display: "flex", flexDirection: "column", listStyleType: "none", margin: 0, padding: 0 },
  next: { width: "100%", justifyContent: "flex-start", columnGap: tokens.spacingHorizontalM },
  title: { flexShrink: 1, minWidth: 0 },
  artist: { flex: 1, minWidth: 0, textAlign: "left", color: tokens.colorNeutralForeground2 },
  duration: { color: tokens.colorNeutralForeground2 },
});

export function LyricsPanel({ fileId, currentTime, onSeek }: {
  fileId?: number;
  currentTime: number;
  onSeek: (seconds: number) => void;
}) {
  const styles = useStyles();
  const linesRef = useRef<HTMLDivElement | null>(null);
  const { data, isLoading, isError } = useQuery({
    queryKey: ["trackFileLyrics", fileId],
    queryFn: () => api.getFileLyrics(fileId!),
    enabled: fileId !== undefined,
  });
  const lines = data?.lines ?? [];
  const active = lines.filter((line) => line.time !== null && line.time <= currentTime).length - 1;

  useEffect(() => {
    const panel = linesRef.current?.offsetParent;
    if (!panel) return;
    const line = linesRef.current?.querySelector<HTMLElement>("[aria-current]");
    // Before the first line, a new song starts at the top.
    const top = line ? line.offsetTop - (panel.clientHeight - line.offsetHeight) / 2 : 0;
    panel.scrollTo?.({ top, behavior: "smooth" });
  }, [active, data]);

  if (isLoading) return <div className={styles.message}><Spinner size="small" label="Loading lyrics" /></div>;
  if (lines.length === 0) {
    return (
      <div className={styles.message}>
        <Text>
          {fileId === undefined ? "Lyrics are shown for songs in your library, not for previews."
            : isError ? "The lyrics could not be read." : "This song has no lyrics."}
        </Text>
      </div>
    );
  }
  return (
    <div ref={linesRef} className={mergeClasses(styles.lyrics, data?.synchronized && styles.timed)}>
      {lines.map(({ time, text }, index) => time === null
        ? <Text key={index} size={400}>{text || "\u00a0"}</Text>
        : (
          <Button
            key={index}
            appearance="transparent"
            className={mergeClasses(styles.line, index !== active && styles.waiting)}
            aria-current={index === active || undefined}
            onClick={() => onSeek(time)}
          >
            {text || "♪"}
          </Button>
        ))}
    </div>
  );
}

export function UpNextPanel({ tracks, onPlay }: { tracks: readonly TrackListItem[]; onPlay: (track: TrackListItem) => void }) {
  const styles = useStyles();
  if (tracks.length === 0) return <div className={styles.message}><Text>This is the last song of the list.</Text></div>;
  return (
    <ol className={styles.list} aria-label="Up next">
      {tracks.slice(0, UP_NEXT_SHOWN).map((track) => (
        <li key={track.id}>
          <Button appearance="subtle" className={styles.next} onClick={() => onPlay(track)}>
            <Text truncate wrap={false} weight="semibold" className={styles.title}>{track.title}</Text>
            <Text truncate wrap={false} className={styles.artist}>{track.artist_name}</Text>
            {track.duration ? <Text className={styles.duration}>{formatDurationSeconds(track.duration)}</Text> : null}
          </Button>
        </li>
      ))}
    </ol>
  );
}
