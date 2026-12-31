import { useMemo } from "react";
import {
  Badge,
  Button,
  FluentProvider,
  Link,
  OverlayDrawer,
  Tab,
  TabList,
  Text,
  ToggleButton,
  makeStaticStyles,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import {
  ChevronDown24Regular,
  Dismiss24Regular,
  MusicNote224Regular,
} from "@fluentui/react-icons";
import { useNavigate } from "react-router-dom";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { ArtistCredits } from "@/components/ui/ArtistCredits";
import { CoverThumb } from "@/components/ui/CoverThumb";
import { NextButton, PlayPauseButton, PlayerTime, PreviousButton } from "@/components/ui/PlayerControls";
import { SeekBar, type SeekBarProps } from "@/components/ui/SeekBar";
import type { AudioPlayback } from "@/hooks/useAudioPlayback";
import { EXPANDED_MIN_WIDTH, MEDIUM_MIN_WIDTH } from "@/hooks/useBreakpoint";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useTheme } from "@/providers/themeContext";
import { artworkThemes } from "@/theme/theme";
import type { TrackListItem } from "@/types/track-list";
import { contentLayerStyles } from "@/theme/materials";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";
import { useUltraBlur } from "@/ultrablur/useUltraBlur";
import { useUltraBlurLayers } from "@/ultrablur/useUltraBlurLayers";
import { navigateToAlbumTrack } from "@/utils/albumNavigation";
import { LyricsPanel, UpNextPanel } from "./PlayerPanels";
import { Lyrics, UpNext } from "./playerIcons";

export type PlayerView = "cover" | "lyrics" | "next";

/** Everything beside each other, as on a desktop. */
const sideBySide = `(min-width: ${EXPANDED_MIN_WIDTH}px) and (min-height: 600px)`;
/** A phone on its side: the cover beside the controls. */
const lowMedia = `@media (min-width: ${MEDIUM_MIN_WIDTH}px) and (max-height: 599px)`;
const sideBySideMedia = `@media ${sideBySide}`;

const fullPlayerClass = "dg-full-player";

/** Fluent keeps the width of the page's scrollbar free behind a dialog; here it would show as a strip beside the player. */
const useStaticStyles = makeStaticStyles({
  [`html:has(.${fullPlayerClass})`]: { scrollbarGutter: "auto !important" },
  [`:root .fui-OverlayDrawer.${fullPlayerClass}`]: { borderRight: "none" },
});

/** Between the groups: roomy, and the first to give way on a low screen. */
const groupGap = "clamp(8px, 2.5vh, 24px)";

const COVER_MAX = "440px";

const useStyles = makeStyles({
  drawer: { width: "100%", height: "100%", maxHeight: "100%", overflow: "hidden" },
  root: { width: "100%", height: "100%", position: "relative", backgroundColor: "transparent" },
  // The colours of a page: the same layer over the same base.
  layer: { ...contentLayerStyles, position: "relative", height: "100%" },
  layout: {
    height: "100%",
    boxSizing: "border-box",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gridTemplateRows: "auto minmax(0, 1fr) auto",
    gridTemplateAreas: '"top" "stage" "controls"',
    rowGap: groupGap,
    columnGap: tokens.spacingHorizontalXXXL,
    maxWidth: "640px",
    margin: "0 auto",
    paddingTop: `max(${tokens.spacingVerticalS}, env(safe-area-inset-top))`,
    paddingBottom: `max(${tokens.spacingVerticalL}, env(safe-area-inset-bottom))`,
    paddingLeft: `max(${tokens.spacingHorizontalXL}, env(safe-area-inset-left))`,
    paddingRight: `max(${tokens.spacingHorizontalXL}, env(safe-area-inset-right))`,
    [lowMedia]: {
      maxWidth: "none",
      gridTemplateColumns: "minmax(0, 2fr) minmax(0, 3fr)",
      gridTemplateRows: "auto minmax(0, 1fr)",
      gridTemplateAreas: '"top top" "stage controls"',
      rowGap: 0,
    },
    [sideBySideMedia]: {
      // Two halves of the window, so the cover stands free in the middle of its own.
      maxWidth: "1920px",
      gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
      // The empty rows keep the cover and its controls together in the middle.
      gridTemplateRows: `auto 1fr minmax(0, ${COVER_MAX}) auto 1fr`,
      gridTemplateAreas: '"top top" ". side" "stage side" "controls side" ". side"',
      paddingLeft: tokens.spacingHorizontalXXXL,
      paddingRight: tokens.spacingHorizontalXXXL,
    },
  },
  top: { gridArea: "top", display: "flex", justifyContent: "space-between" },
  stage: { gridArea: "stage", minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center", containerType: "size" },
  cover: {
    width: `min(100cqw, 100cqh, ${COVER_MAX})`,
    aspectRatio: "1",
    objectFit: "cover",
    borderRadius: tokens.borderRadiusXLarge,
    boxShadow: tokens.shadow28,
  },
  coverFallback: { display: "flex", alignItems: "center", justifyContent: "center", color: tokens.colorNeutralForeground3, backgroundColor: tokens.colorNeutralBackground1 },
  controls: {
    gridArea: "controls",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    rowGap: groupGap,
    width: "100%",
    maxWidth: COVER_MAX,
    justifySelf: "center",
    [lowMedia]: { alignSelf: "center" },
  },
  row: { display: "flex", alignItems: "center", justifyContent: "center", width: "100%", columnGap: tokens.spacingHorizontalS },
  transport: { columnGap: tokens.spacingHorizontalXXL },
  names: { display: "flex", flexDirection: "column", alignItems: "center", rowGap: tokens.spacingVerticalXS, maxWidth: "100%", textAlign: "center" },
  title: { overflowWrap: "anywhere" },
  quiet: { color: tokens.colorNeutralForeground2 },
  panels: { color: tokens.colorNeutralForeground2 },
  side: { gridArea: "side", minHeight: 0, display: "flex", flexDirection: "column", rowGap: tokens.spacingVerticalM },
  panel: {
    flex: 1,
    alignSelf: "stretch",
    minHeight: 0,
    overflowY: "auto",
    // Lyric positions are measured from here.
    position: "relative",
    paddingTop: tokens.spacingVerticalM,
    paddingBottom: tokens.spacingVerticalM,
    maskImage: `linear-gradient(transparent, black ${tokens.spacingVerticalM}, black calc(100% - ${tokens.spacingVerticalM}), transparent)`,
  },
});

export interface FullPlayerProps {
  view: PlayerView;
  onView: (view: PlayerView) => void;
  onMinimise: () => void;
  onStop: () => void;
  track: TrackListItem;
  albumTitle: string;
  coverUrl: string | null;
  /** The palette of the cover. */
  colors: UltraBlurColors | null;
  fileId?: number;
  quality?: string;
  playback: Omit<AudioPlayback, "audioRef">;
  seekBar: Omit<SeekBarProps, "playback" | "size">;
  upNext: readonly TrackListItem[];
  onPlay: (track: TrackListItem) => void;
  onPrevious: () => void;
  onNext?: () => void;
}

/** The player over the whole window, in the colours of the cover. */
export function FullPlayer({
  view, onView, onMinimise, onStop, track, albumTitle, coverUrl, colors, fileId, quality, playback, seekBar, upNext, onPlay, onPrevious, onNext,
}: FullPlayerProps) {
  const styles = useStyles();
  const navigate = useNavigate();
  const { isDarkMode } = useTheme();
  const besidePanel = useMediaQuery(sideBySide);
  const layers = useUltraBlurLayers(colors, isDarkMode);
  const theme = useMemo(() => {
    return (colors?.accent && artworkThemes(colors.accent)?.[isDarkMode ? "dark" : "light"]) || undefined;
  }, [colors, isDarkMode]);
  const { currentTime, duration, seek } = playback;
  const albumId = track.album_id ?? track.album?.id ?? null;
  const toggleView = (next: PlayerView) => onView(view === next ? "cover" : next);
  const sideView = view === "lyrics" ? "lyrics" : "next";

  const panel = (name: "lyrics" | "next") => (
    <div className={styles.panel}>
      {name === "lyrics"
        ? <LyricsPanel fileId={fileId} currentTime={currentTime} onSeek={seek} />
        : <UpNextPanel tracks={upNext} onPlay={onPlay} />}
    </div>
  );

  return (
    <FluentProvider theme={theme} className={styles.root}>
      <UltraBlurBackground layers={layers} />
      <div className={styles.layer}>
        <div className={styles.layout}>
          <div className={styles.top}>
            <Button appearance="subtle" size="large" icon={<ChevronDown24Regular />} aria-label="Minimise player" onClick={onMinimise} />
            <Button appearance="subtle" size="large" icon={<Dismiss24Regular />} aria-label="Stop playing" onClick={onStop} />
          </div>
          <div className={styles.stage}>
            {view === "cover" || besidePanel ? (
              <CoverThumb
                src={coverUrl}
                className={styles.cover}
                fallback={<div className={mergeClasses(styles.cover, styles.coverFallback)}><MusicNote224Regular /></div>}
              />
            ) : panel(view)}
          </div>
          <div className={styles.controls}>
            <div className={styles.row}>
              <PlayerTime seconds={currentTime} />
              <SeekBar {...seekBar} playback={playback} size="large" />
              <PlayerTime seconds={Math.max(0, duration - currentTime)} remaining />
            </div>
            <div className={styles.names}>
              <Text as="h2" size={500} weight="semibold" className={styles.title}>{track.title}</Text>
              {track.artist_name ? <Text size={400}><ArtistCredits track={track} /></Text> : null}
              {albumTitle ? (
                <Link as="button" appearance="subtle" disabled={!albumId} onClick={() => albumId && navigateToAlbumTrack(navigate, albumId, track.id)}>
                  <Text className={styles.quiet}>{albumTitle}</Text>
                </Link>
              ) : null}
            </div>
            <div className={mergeClasses(styles.row, styles.transport)}>
              <PreviousButton large onClick={onPrevious} />
              <PlayPauseButton large playback={playback} />
              <NextButton large onClick={onNext} />
            </div>
            {quality ? <Badge appearance="outline" color="informative" size="large">{quality}</Badge> : null}
            {besidePanel ? null : (
              <div className={mergeClasses(styles.row, styles.transport, styles.panels)}>
                <AppTooltip content="Lyrics" relationship="label">
                  <ToggleButton appearance="subtle" size="large" icon={<Lyrics />} checked={view === "lyrics"} onClick={() => toggleView("lyrics")} aria-label="Lyrics" />
                </AppTooltip>
                <AppTooltip content="Up next" relationship="label">
                  <ToggleButton appearance="subtle" size="large" icon={<UpNext />} checked={view === "next"} onClick={() => toggleView("next")} aria-label="Up next" />
                </AppTooltip>
              </div>
            )}
          </div>
          {besidePanel ? (
            <div className={styles.side}>
              <TabList selectedValue={sideView} onTabSelect={(_, data) => onView(data.value as PlayerView)}>
                <Tab value="next">Up next</Tab>
                <Tab value="lyrics">Lyrics</Tab>
              </TabList>
              {panel(sideView)}
            </div>
          ) : null}
        </div>
      </div>
    </FluentProvider>
  );
}

/** Slides over the page. Its contents only exist while it is open; the palette is ready before that. */
export function FullPlayerDrawer({ view, ...props }: Omit<FullPlayerProps, "view" | "colors"> & { view: PlayerView | undefined }) {
  useStaticStyles();
  const styles = useStyles();
  const { artworkColors } = useTheme();
  const { colors } = useUltraBlur({ imageUrl: artworkColors === "off" ? undefined : props.coverUrl ?? undefined });
  return (
    <OverlayDrawer position="bottom" size="full" className={mergeClasses(fullPlayerClass, styles.drawer)} open={view !== undefined} onOpenChange={props.onMinimise} aria-label="Now playing">
      <FullPlayer {...props} colors={colors} view={view ?? "cover"} />
    </OverlayDrawer>
  );
}
