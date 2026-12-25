import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Link, Text, ToggleButton, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Dismiss20Regular, MusicNote224Regular, NavigationPlay20Filled, NavigationPlay20Regular, TextQuote20Filled, TextQuote20Regular, bundleIcon } from "@fluentui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { AudioPlayer } from "@/components/ui/AudioPlayer";
import { LyricsPanel, UpNextPanel } from "./PlayerPanels";
import { playerHeightCssVariable } from "@/components/ui/sharedLayoutStyles";
import { breakpointMedia } from "@/hooks/useBreakpoint";
import { useHeightVariable } from "@/hooks/useHeightVariable";
import { forcedColorsMedia } from "@/theme/materials";
import { ChromeBackdrop } from "@/ultrablur/ChromeBackdrop";
import { materialTokens } from "@/theme/theme";
import { api } from "@/services/api";
import type { TrackListItem } from "@/types/track-list";
import { navigateToAlbumTrack } from "@/utils/albumNavigation";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { mediaCoverSrc } from "@/utils/artwork";

const Lyrics = bundleIcon(TextQuote20Filled, TextQuote20Regular);
const UpNext = bundleIcon(NavigationPlay20Filled, NavigationPlay20Regular);

/** Further into a song, "previous" starts it over, as in other players. */
const RESTART_AFTER_SECONDS = 3;

const useStyles = makeStyles({
  root: {
    position: "sticky",
    bottom: 0,
    zIndex: 40,
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    gridTemplateAreas: '"panel panel" "track actions" "controls controls"',
    alignItems: "center",
    columnGap: tokens.spacingHorizontalM,
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
    paddingBottom: `max(${tokens.spacingVerticalS}, env(safe-area-inset-bottom))`,
    [breakpointMedia.medium]: {
      gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr) minmax(max-content, 1fr)",
      gridTemplateAreas: '"panel panel panel" "track controls actions"',
    },
  },
  backdrop: {
    // Beside the navigation pane the content draws the edge (Layout).
    [breakpointMedia.compactOnly]: { borderTop: `${tokens.strokeWidthThin} solid ${materialTokens.strokeSurface}` },
    [forcedColorsMedia]: { backgroundColor: "Canvas", borderTop: "1px solid CanvasText" },
  },
  track: {
    gridArea: "track",
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalM,
    minWidth: 0,
  },
  cover: {
    width: "48px",
    height: "48px",
    flexShrink: 0,
    borderRadius: tokens.borderRadiusMedium,
    objectFit: "cover",
    [breakpointMedia.medium]: { width: "56px", height: "56px" },
  },
  coverFallback: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: materialTokens.fillCard,
    color: tokens.colorNeutralForeground3,
  },
  names: { display: "flex", flexDirection: "column", alignItems: "flex-start", minWidth: 0 },
  title: {
    maxWidth: "100%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontWeight: tokens.fontWeightSemibold,
  },
  artist: { color: tokens.colorNeutralForeground2, maxWidth: "100%" },
  controls: { gridArea: "controls", minWidth: 0 },
  actions: { gridArea: "actions", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: tokens.spacingHorizontalXS },
  panel: {
    gridArea: "panel",
    maxHeight: "min(50vh, 420px)",
    overflowY: "auto",
    marginBottom: tokens.spacingVerticalS,
    // Lyric positions are measured from here.
    position: "relative",
    // A long line would otherwise widen the columns below and move the buttons.
    contain: "inline-size",
  },
});

export interface PlayerBarProps {
  track: TrackListItem;
  src: string;
  hlsSrc?: string;
  /** The library file that plays; absent for a provider preview. */
  fileId?: number;
  upNext: readonly TrackListItem[];
  onPlay: (track: TrackListItem) => void;
  onPrevious?: () => void;
  onNext?: () => void;
  onEnded: () => void;
  onPlaybackError: () => void;
  onClose: () => void;
}

export function PlayerBar({ track, src, hlsSrc, fileId, upNext, onPlay, onPrevious, onNext, onEnded, onPlaybackError, onClose }: PlayerBarProps) {
  const styles = useStyles();
  const rootRef = useHeightVariable(playerHeightCssVariable);
  const navigate = useNavigate();
  const { setPlayingArtwork } = useUltraBlurContext();
  const [panel, setPanel] = useState<"lyrics" | "next" | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const positionRef = useRef(0);
  const seekRef = useRef<((seconds: number) => void) | null>(null);
  const handleTimeChange = useCallback((seconds: number) => {
    positionRef.current = seconds;
    setCurrentTime(seconds);
  }, []);
  const goBack = useCallback(() => {
    if (onPrevious && positionRef.current <= RESTART_AFTER_SECONDS) onPrevious();
    else seekRef.current?.(0);
  }, [onPrevious]);
  const togglePanel = (name: "lyrics" | "next") => setPanel((open) => (open === name ? null : name));
  const { data: waveform } = useQuery({
    queryKey: ["trackFileWaveform", fileId],
    queryFn: ({ signal }) => api.getFileWaveform(fileId!, signal),
    enabled: fileId !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  const albumId = track.album_id ?? track.album?.id ?? null;
  const albumTitle = track.album?.title ?? track.album_title ?? "";
  const coverUrl = mediaCoverSrc({ cover: track.cover_url ?? track.album_cover ?? track.album?.cover_id });

  useEffect(() => {
    setPlayingArtwork(coverUrl ?? undefined);
    return () => setPlayingArtwork(undefined);
  }, [coverUrl, setPlayingArtwork]);

  // Lock screen, headset and media keys.
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist_name ?? "",
      album: albumTitle,
      artwork: coverUrl ? [{ src: new URL(coverUrl, window.location.href).href }] : [],
    });
    return () => { navigator.mediaSession.metadata = null; };
  }, [albumTitle, coverUrl, track.artist_name, track.title]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.setActionHandler("previoustrack", goBack);
    navigator.mediaSession.setActionHandler("nexttrack", onNext ?? null);
    return () => {
      navigator.mediaSession.setActionHandler("previoustrack", null);
      navigator.mediaSession.setActionHandler("nexttrack", null);
    };
  }, [goBack, onNext]);

  return (
    <section ref={rootRef} className={styles.root} aria-label="Player">
      <ChromeBackdrop className={styles.backdrop} />
      {panel ? (
        <div className={styles.panel}>
          {panel === "lyrics"
            ? <LyricsPanel fileId={fileId} currentTime={currentTime} onSeek={(seconds) => seekRef.current?.(seconds)} />
            : <UpNextPanel tracks={upNext} onPlay={onPlay} />}
        </div>
      ) : null}
      <div className={styles.track}>
        {coverUrl
          ? <img src={coverUrl} alt="" className={styles.cover} />
          : <span className={mergeClasses(styles.cover, styles.coverFallback)}><MusicNote224Regular /></span>}
        <div className={styles.names}>
          {albumId ? (
            <Link as="button" appearance="subtle" className={styles.title} onClick={() => navigateToAlbumTrack(navigate, albumId, track.id)}>
              {track.title}
            </Link>
          ) : <Text className={styles.title}>{track.title}</Text>}
          {track.artist_name ? <Text size={200} truncate wrap={false} className={styles.artist}>{track.artist_name}</Text> : null}
        </div>
      </div>
      <div className={styles.controls}>
        <AudioPlayer
          src={src}
          hlsSrc={hlsSrc}
          knownDuration={track.duration}
          waveform={waveform?.levels}
          skip={{ onPrevious: goBack, onNext }}
          onEnded={onEnded}
          onPlaybackError={onPlaybackError}
          onTimeChange={handleTimeChange}
          seekRef={seekRef}
        />
      </div>
      <div className={styles.actions}>
        <AppTooltip content="Lyrics" relationship="label">
          <ToggleButton appearance="subtle" icon={<Lyrics />} checked={panel === "lyrics"} onClick={() => togglePanel("lyrics")} aria-label="Lyrics" />
        </AppTooltip>
        <AppTooltip content="Up next" relationship="label">
          <ToggleButton appearance="subtle" icon={<UpNext />} checked={panel === "next"} onClick={() => togglePanel("next")} aria-label="Up next" />
        </AppTooltip>
        <AppTooltip content="Stop" relationship="label">
          <Button appearance="subtle" icon={<Dismiss20Regular />} onClick={onClose} aria-label="Close player" />
        </AppTooltip>
      </div>
    </section>
  );
}
