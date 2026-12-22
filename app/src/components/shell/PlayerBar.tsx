import { useEffect } from "react";
import { Button, Link, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { Dismiss20Regular, MusicNote224Regular } from "@fluentui/react-icons";
import { useNavigate } from "react-router-dom";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { AudioPlayer } from "@/components/ui/AudioPlayer";
import { breakpointMedia } from "@/hooks/useBreakpoint";
import { acrylicChromeAttribute, acrylicSurfaceStyles, forcedColorsMedia } from "@/theme/materials";
import { materialTokens } from "@/theme/theme";
import type { TrackListItem } from "@/types/track-list";
import { navigateToAlbumTrack } from "@/utils/albumNavigation";
import { mediaCoverSrc } from "@/utils/artwork";

const useStyles = makeStyles({
  root: {
    position: "sticky",
    bottom: 0,
    zIndex: 40,
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    gridTemplateAreas: '"track close" "controls controls"',
    alignItems: "center",
    columnGap: tokens.spacingHorizontalM,
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalL}`,
    paddingBottom: `max(${tokens.spacingVerticalS}, env(safe-area-inset-bottom))`,
    ...acrylicSurfaceStyles,
    borderTop: `${tokens.strokeWidthThin} solid ${materialTokens.strokeSurface}`,
    [forcedColorsMedia]: { backgroundColor: "Canvas", borderTop: "1px solid CanvasText" },
    [breakpointMedia.medium]: {
      gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr) auto",
      gridTemplateAreas: '"track controls close"',
      paddingLeft: tokens.spacingHorizontalXXL,
      paddingRight: tokens.spacingHorizontalXXL,
    },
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
  },
  coverFallback: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: tokens.colorNeutralBackgroundAlpha2,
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
  close: { gridArea: "close" },
});

export interface PlayerBarProps {
  track: TrackListItem;
  src: string;
  hlsSrc?: string;
  onPrevious?: () => void;
  onNext?: () => void;
  onEnded: () => void;
  onPlaybackError: () => void;
  onClose: () => void;
}

export function PlayerBar({ track, src, hlsSrc, onPrevious, onNext, onEnded, onPlaybackError, onClose }: PlayerBarProps) {
  const styles = useStyles();
  const navigate = useNavigate();
  const albumId = track.album_id ?? track.album?.id ?? null;
  const albumTitle = track.album?.title ?? track.album_title ?? "";
  const coverUrl = mediaCoverSrc({ cover: track.cover_url ?? track.album_cover ?? track.album?.cover_id });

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
    navigator.mediaSession.setActionHandler("previoustrack", onPrevious ?? null);
    navigator.mediaSession.setActionHandler("nexttrack", onNext ?? null);
    return () => {
      navigator.mediaSession.setActionHandler("previoustrack", null);
      navigator.mediaSession.setActionHandler("nexttrack", null);
    };
  }, [onNext, onPrevious]);

  return (
    <section className={styles.root} aria-label="Player" {...acrylicChromeAttribute}>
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
          skip={{ onPrevious, onNext }}
          onEnded={onEnded}
          onPlaybackError={onPlaybackError}
        />
      </div>
      <AppTooltip content="Stop" relationship="label">
        <Button className={styles.close} appearance="subtle" icon={<Dismiss20Regular />} onClick={onClose} aria-label="Close player" />
      </AppTooltip>
    </section>
  );
}
