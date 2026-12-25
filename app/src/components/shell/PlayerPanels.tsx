import { useEffect, useRef } from "react";
import { Button, Spinner, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { MusicNote220Regular } from "@fluentui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { CoverThumb } from "@/components/ui/CoverThumb";
import { api } from "@/services/api";
import type { TrackListItem } from "@/types/track-list";
import { mediaCoverProxySrc } from "@/utils/artwork";
import { formatDurationSeconds } from "@/utils/format";

const UP_NEXT_SHOWN = 50;
/** A shorter silence between two lines gets no line of its own. */
const INSTRUMENTAL_BREAK_SECONDS = 5;
/** Who scrolls through the lyrics is not pulled back at the next line. */
const READING_MS = 5000;

const useStyles = makeStyles({
  message: { display: "flex", alignItems: "center", justifyContent: "center", minHeight: "120px", color: tokens.colorNeutralForeground2 },
  lyrics: { display: "flex", flexDirection: "column", alignItems: "center", rowGap: tokens.spacingVerticalXS, textAlign: "center" },
  line: {
    fontSize: tokens.fontSizeBase500,
    lineHeight: tokens.lineHeightBase500,
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground1,
    ":hover": { color: tokens.colorNeutralForeground1 },
    ":hover:active": { color: tokens.colorNeutralForeground1 },
    transitionProperty: "opacity",
    transitionDuration: tokens.durationNormal,
  },
  waiting: { opacity: 0.5, ":hover": { opacity: 1 }, ":focus-visible": { opacity: 1 } },
  list: { display: "flex", flexDirection: "column", listStyleType: "none", margin: "0 auto", padding: 0, maxWidth: "720px" },
  next: { width: "100%", justifyContent: "flex-start", columnGap: tokens.spacingHorizontalM, paddingLeft: tokens.spacingHorizontalS, paddingRight: tokens.spacingHorizontalS },
  cover: { width: "40px", height: "40px", flexShrink: 0, borderRadius: tokens.borderRadiusMedium, objectFit: "cover" },
  coverFallback: { display: "flex", alignItems: "center", justifyContent: "center", color: tokens.colorNeutralForeground3 },
  names: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", alignItems: "stretch", textAlign: "left" },
  quiet: { color: tokens.colorNeutralForeground2 },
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
  const scrolledAtRef = useRef(0);
  const holdScroll = () => { scrolledAtRef.current = Date.now(); };
  const lines = (data?.lines ?? []).filter(({ time, text }, index, all) =>
    time === null || text || (all[index + 1]?.time ?? 0) - time >= INSTRUMENTAL_BREAK_SECONDS);
  const active = lines.filter((line) => line.time !== null && line.time <= currentTime).length - 1;

  useEffect(() => {
    const panel = linesRef.current?.offsetParent;
    if (!panel || Date.now() - scrolledAtRef.current < READING_MS) return;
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
    <div ref={linesRef} className={styles.lyrics} onWheel={holdScroll} onTouchMove={holdScroll}>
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
            <CoverThumb
              src={mediaCoverProxySrc({ cover: track.cover_url }, 250)}
              className={styles.cover}
              fallback={<span className={mergeClasses(styles.cover, styles.coverFallback)}><MusicNote220Regular /></span>}
            />
            <span className={styles.names}>
              <Text truncate wrap={false} weight="semibold">{track.title}</Text>
              {track.artist_name ? <Text truncate wrap={false} size={200} className={styles.quiet}>{track.artist_name}</Text> : null}
            </span>
            {track.duration ? <Text className={styles.quiet}>{formatDurationSeconds(track.duration)}</Text> : null}
          </Button>
        </li>
      ))}
    </ol>
  );
}
