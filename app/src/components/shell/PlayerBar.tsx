import { useCallback, useEffect, useRef } from "react";
import { Button, Link, ProgressBar, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Dismiss20Regular, MusicNote224Regular } from "@fluentui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { CoverThumb } from "@/components/ui/CoverThumb";
import { NextButton, PlayPauseButton, PlayerTime, PreviousButton, VolumeControl } from "@/components/ui/PlayerControls";
import { SeekBar } from "@/components/ui/SeekBar";
import { playerHeightCssVariable } from "@/components/ui/sharedLayoutStyles";
import { useAudioPlayback } from "@/hooks/useAudioPlayback";
import { breakpointMedia, useBreakpoint } from "@/hooks/useBreakpoint";
import { useHeightVariable } from "@/hooks/useHeightVariable";
import { forcedColorsMedia } from "@/theme/materials";
import { ChromeBackdrop } from "@/ultrablur/ChromeBackdrop";
import { materialTokens } from "@/theme/theme";
import { api } from "@/services/api";
import type { TrackListItem } from "@/types/track-list";
import { navigateToAlbumTrack } from "@/utils/albumNavigation";
import { useTheme } from "@/providers/themeContext";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { mediaCoverSrc } from "@/utils/artwork";
import { describeLocalFileQuality, type LocalFileQualityProps } from "@/utils/localQualityTooltip";
import { FullPlayerDrawer, type PlayerView } from "./FullPlayer";
import { Lyrics, UpNext } from "./playerIcons";

/** Further into a song, "previous" starts it over, as in other players. */
const RESTART_AFTER_SECONDS = 3;
const SEEK_STEP_SECONDS = 5;

const IGNORED_SHORTCUT_TARGET = [
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "button",
  "a",
  "summary",
  "[role='button']",
  "[role='link']",
  "[role='slider']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='option']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='radio']",
  "[role='combobox']",
  "[role='listbox']",
  "[role='spinbutton']",
  "[role='textbox']",
].join(",");

function isIgnoredShortcutElement(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  if ((node as HTMLElement).isContentEditable) return true;
  return Boolean(node.closest(IGNORED_SHORTCUT_TARGET));
}

const useStyles = makeStyles({
  root: {
    position: "sticky",
    bottom: 0,
    zIndex: 40,
    display: "flex",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalXS,
    paddingRight: tokens.spacingHorizontalS,
    paddingBottom: "env(safe-area-inset-bottom)",
    [breakpointMedia.medium]: {
      display: "grid",
      gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr) minmax(max-content, 1fr)",
      columnGap: tokens.spacingHorizontalM,
      padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
      paddingBottom: `max(${tokens.spacingVerticalS}, env(safe-area-inset-bottom))`,
    },
  },
  backdrop: {
    // Beside the navigation pane the content draws the edge (Layout).
    [breakpointMedia.compactOnly]: { borderTop: `${tokens.strokeWidthThin} solid ${materialTokens.strokeSurface}` },
    [forcedColorsMedia]: { backgroundColor: "Canvas", borderTop: "1px solid CanvasText" },
  },
  progress: { position: "absolute", top: 0, left: 0, right: 0, backgroundColor: "transparent" },
  track: {
    flex: 1,
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalM,
    minWidth: 0,
  },
  open: { justifyContent: "flex-start", padding: 0, border: "none", borderRadius: 0, fontWeight: "inherit", textAlign: "left" },
  coverButton: { padding: 0, minWidth: 0, border: "none", flexShrink: 0 },
  cover: {
    display: "block",
    width: "60px",
    height: "60px",
    flexShrink: 0,
    objectFit: "cover",
    [breakpointMedia.medium]: { width: "56px", height: "56px", borderRadius: tokens.borderRadiusMedium },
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
  controls: { display: "flex", alignItems: "center", gap: tokens.spacingHorizontalS, minWidth: 0 },
  actions: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: tokens.spacingHorizontalXS },
});

export interface PlayerBarProps {
  track: TrackListItem;
  src: string;
  hlsSrc?: string;
  /** The library file that plays; absent for a provider preview. */
  file?: LocalFileQualityProps & { id: number };
  upNext: readonly TrackListItem[];
  onPlay: (track: TrackListItem) => void;
  onPrevious?: () => void;
  onNext?: () => void;
  onEnded: () => void;
  onPlaybackError: () => void;
  onClose: () => void;
}

export function PlayerBar({ track, src, hlsSrc, file, upNext, onPlay, onPrevious, onNext, onEnded, onPlaybackError, onClose }: PlayerBarProps) {
  const styles = useStyles();
  const rootRef = useHeightVariable(playerHeightCssVariable);
  const navigate = useNavigate();
  const location = useLocation();
  const compact = useBreakpoint() === "compact";
  const { seekBarShape } = useTheme();
  const { setPlayingArtwork } = useUltraBlurContext();
  const { audioRef, ...playback } = useAudioPlayback({ src, hlsSrc, knownDuration: track.duration, onEnded, onPlaybackError });
  const { currentTime, duration, seek } = playback;
  const inFirstSeconds = currentTime <= RESTART_AFTER_SECONDS;
  const goBack = useCallback(() => {
    if (onPrevious && inFirstSeconds) onPrevious();
    else seek(0);
  }, [inFirstSeconds, onPrevious, seek]);

  // The full-screen player is a step in the history, so the back button of a phone closes it.
  const state = location.state as { player?: PlayerView } | null;
  const view = state?.player;
  const show = (player: PlayerView) => navigate(location, { state: { ...state, player }, replace: view !== undefined });
  const minimise = () => navigate(-1);

  const fileId = file?.id;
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

  const shortcutsRef = useRef({
    toggle: playback.toggle,
    toggleMute: playback.toggleMute,
    seek,
    currentTime,
    goBack,
    onNext,
  });
  useEffect(() => {
    shortcutsRef.current = {
      toggle: playback.toggle,
      toggleMute: playback.toggleMute,
      seek,
      currentTime,
      goBack,
      onNext,
    };
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isIgnoredShortcutElement(event.target) || isIgnoredShortcutElement(document.activeElement)) return;

      const actions = shortcutsRef.current;

      if ((event.key === " " || event.code === "Space") && !event.shiftKey) {
        if (event.repeat) return;
        event.preventDefault();
        actions.toggle();
        return;
      }

      if (event.key === "m" || event.key === "M") {
        if (event.repeat) return;
        event.preventDefault();
        actions.toggleMute();
        return;
      }

      if (event.key === "ArrowLeft" && !event.shiftKey) {
        event.preventDefault();
        actions.seek(actions.currentTime - SEEK_STEP_SECONDS);
        return;
      }

      if (event.key === "ArrowRight" && !event.shiftKey) {
        event.preventDefault();
        actions.seek(actions.currentTime + SEEK_STEP_SECONDS);
        return;
      }

      if (event.shiftKey && !event.repeat && (event.key === "N" || event.key === "n")) {
        if (!actions.onNext) return;
        event.preventDefault();
        actions.onNext();
        return;
      }

      if (event.shiftKey && !event.repeat && (event.key === "P" || event.key === "p")) {
        event.preventDefault();
        actions.goBack();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const cover = (
    <CoverThumb
      src={coverUrl}
      className={styles.cover}
      fallback={<span className={mergeClasses(styles.cover, styles.coverFallback)}><MusicNote224Regular /></span>}
    />
  );
  const artist = track.artist_name
    ? <Text size={200} truncate wrap={false} className={styles.artist}>{track.artist_name}</Text>
    : null;
  const seekBar = { source: src, waveform: waveform && { levels: waveform.levels, shape: seekBarShape } };

  return (
    <section ref={rootRef} className={styles.root} aria-label="Player">
      <ChromeBackdrop className={styles.backdrop} />
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- The full-screen player shows the lyrics. */}
      <audio ref={audioRef} preload="metadata" aria-hidden="true" tabIndex={-1} />
      {compact ? (
        <>
          <ProgressBar className={styles.progress} shape="square" value={duration > 0 ? currentTime / duration : 0} aria-hidden="true" />
          <Button appearance="transparent" className={mergeClasses(styles.track, styles.open)} aria-label={`Open player: ${track.title}`} onClick={() => show("cover")}>
            {cover}
            <span className={styles.names}>
              <Text className={styles.title}>{track.title}</Text>
              {artist}
            </span>
          </Button>
          <PlayPauseButton playback={playback} />
          <NextButton onClick={onNext} />
        </>
      ) : (
        <>
          <div className={styles.track}>
            <AppTooltip content="Open player" relationship="label">
              <Button appearance="transparent" className={styles.coverButton} aria-label="Open player" onClick={() => show("cover")}>{cover}</Button>
            </AppTooltip>
            <div className={styles.names}>
              {albumId ? (
                <Link as="button" appearance="subtle" className={styles.title} onClick={() => navigateToAlbumTrack(navigate, albumId, track.id)}>
                  {track.title}
                </Link>
              ) : <Text className={styles.title}>{track.title}</Text>}
              {artist}
            </div>
          </div>
          <div className={styles.controls}>
            <PreviousButton onClick={goBack} />
            <PlayPauseButton playback={playback} />
            <NextButton onClick={onNext} />
            <PlayerTime seconds={currentTime} />
            <SeekBar {...seekBar} playback={playback} />
            <PlayerTime seconds={duration} />
          </div>
          <div className={styles.actions}>
            <VolumeControl playback={playback} compact />
            <AppTooltip content="Lyrics" relationship="label">
              <Button appearance="subtle" icon={<Lyrics />} onClick={() => show("lyrics")} aria-label="Lyrics" />
            </AppTooltip>
            <AppTooltip content="Up next" relationship="label">
              <Button appearance="subtle" icon={<UpNext />} onClick={() => show("next")} aria-label="Up next" />
            </AppTooltip>
            <AppTooltip content="Stop" relationship="label">
              <Button appearance="subtle" icon={<Dismiss20Regular />} onClick={onClose} aria-label="Close player" />
            </AppTooltip>
          </div>
        </>
      )}
      <FullPlayerDrawer
        view={view}
        onView={show}
        onMinimise={minimise}
        onStop={() => { minimise(); onClose(); }}
        track={track}
        albumTitle={albumTitle}
        coverUrl={coverUrl}
        fileId={fileId}
        quality={file && describeLocalFileQuality(file)}
        playback={playback}
        seekBar={seekBar}
        upNext={upNext}
        onPlay={onPlay}
        onPrevious={goBack}
        onNext={onNext}
      />
    </section>
  );
}
