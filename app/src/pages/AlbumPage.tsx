import { Fragment, useState, useCallback, useMemo, useLayoutEffect, useRef, useEffect } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { useMutation, useQueryClient, useQuery } from "@tanstack/react-query";
import { formatDurationSeconds } from "@/utils/format";
import {
  AvatarGroup,
  AvatarGroupItem,
  Button,
  Text,
  Title1,
  Title2,
  Spinner,
  Dialog,
  DialogSurface,
  DialogBody,
  DialogTitle,
  DialogContent,
  DialogActions,
  Checkbox,
  makeStyles,
  tokens,
  Tab,
  TabList,
  createFocusOutlineStyle,
} from "@fluentui/react-components";
import { MediaCard } from "@/components/cards/MediaCard";
import {
  ArrowDownload24Regular,
  Eye24Regular,
  Tag24Regular,
  MusicNote224Regular,
  FolderSync24Regular,
  Play24Regular,
  Play24Filled,
  Stop24Regular,
  Stop24Filled,
  ArrowDownload24Filled,
  Eye24Filled,
  Tag24Filled,
  MusicNote224Filled,
  FolderSync24Filled,
  TagDismiss24Filled,
  TagDismiss24Regular,
  Delete24Filled,
  Delete24Regular,
  bundleIcon
} from "@fluentui/react-icons";
import { compactPageTopOffset } from "@/components/ui/sharedLayoutStyles";
import { api, isNotFoundError } from "@/services/api";
import { NotFoundState } from "@/components/ui/NotFoundState";
import { QualityBadge } from "@/components/ui/QualityBadge";
import {
  ProviderQualityRow,
  type ProviderQualityOffer,
} from "@/components/ui/ProviderQualityPill";
import {
  acquisitionPlanDisplayQuality,
  formatAcquisitionPlanCoverageSummary,
} from "@/utils/acquisitionPlanCoverage";
import { ArtistPersona } from "@/components/ui/ArtistPersona";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { DetailPageSkeleton } from "@/components/ui/LoadingSkeletons";
import { ExpandableMetadataBlock } from "@/components/ui/ExpandableMetadataBlock";
import { TrackInfoDialog, type TrackFileInfo } from "@/components/ui/TrackInfoDialog";
import TrackList from "@/components/TrackList";
import { useCardStyles } from "@/components/cards/cardStyles";
import {
  albumPageQueryKey,
  albumReleaseAvailabilityQueryKey,
  useAlbumPage,
  type AlbumAssociatedVideo,
  type AlbumPageData,
  type AlbumTrack,
} from "@/hooks/useAlbumPage";
import { useMonitoring } from "@/hooks/useMonitoring";
import { useTrackQueueActions } from "@/hooks/useTrackQueueActions";
import { useToast } from "@/hooks/useToast";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useHorizontalScrollRestore } from "@/hooks/useHorizontalScrollRestore";
import { parseWimpLinks } from "@/utils/wimpLinks";
import { formatMetadataAttribution } from "@/utils/date";
import { dispatchActivityRefresh, dispatchLibraryUpdated } from "@/utils/appEvents";
import { useArtworkBrandColor } from "@/hooks/useArtworkBrandColor";
import { useUltraBlurHero } from "@/hooks/useUltraBlurHero";
import { getAlbumRouteTrackTarget } from "@/utils/albumNavigation";
import { mediaCoverProxySrc, mediaCoverSrc } from "@/utils/artwork";
import { formatDescriptiveTrackPosition } from "@/utils/trackPosition";
import { readArtistViewMode, type ArtistViewMode } from "@/utils/artistViewMode";
import type { OverflowAction } from "@/components/overflow/ActionOverflowMenu";
import { usePlayer } from "@/providers/PlayerContext";
import { buildPlayQueue, isInLibrary } from "@/utils/playQueue";
import { DetailActions, type DetailAction } from "@/components/media/DetailActions";
import { DetailArtwork, DetailHeader } from "@/components/media/DetailHeader";
import { getAlbumMonitorActionPresentation } from "@/pages/album/albumMonitorAction";
import {
  RenamePreviewDialog,
  RetagPreviewDialog,
  type RenamePreviewItem,
  type RetagPreviewItem,
} from "@/components/mediafiles/FileMaintenanceDialogs";
import {
  EditionsSummaryBar,
} from "@/pages/album/EditionsSummaryBar";
import {
  ManageEditionsDialog,
} from "@/pages/album/ManageEditionsDialog";
import {
  defaultTrackListEditionId,
  resolveTrackListTabPresentation,
} from "@/pages/album/trackListTabPresentation";

const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);
const Eye24 = bundleIcon(Eye24Filled, Eye24Regular);
const Tag24 = bundleIcon(Tag24Filled, Tag24Regular);
const MusicNote224 = bundleIcon(MusicNote224Filled, MusicNote224Regular);
const FolderSync24 = bundleIcon(FolderSync24Filled, FolderSync24Regular);
const TagDismiss24 = bundleIcon(TagDismiss24Filled, TagDismiss24Regular);
const Delete24 = bundleIcon(Delete24Filled, Delete24Regular);
const Play24 = bundleIcon(Play24Filled, Play24Regular);
const Stop24 = bundleIcon(Stop24Filled, Stop24Regular);

function albumAssociatedVideoElementId(videoId: string): string {
  return `album-associated-video-${videoId}`;
}

const useStyles = makeStyles({
  container: {
    ...compactPageTopOffset,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    width: "100%",
    paddingBottom: `calc(${tokens.spacingVerticalXXXL} * 3)`,
  },
  stateShell: {
    width: "100%",
    alignSelf: "stretch",
  },
  titleBlock: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: tokens.spacingVerticalXS,
    width: "100%",
    minWidth: 0,
    "@media (min-width: 768px)": {
      alignItems: "flex-start",
      gap: tokens.spacingVerticalSNudge,
    },
  },
  albumTitle: {
    width: "100%",
    margin: 0,
    textAlign: "center",
    whiteSpace: "normal",
    wordBreak: "break-word",
    "@media (min-width: 768px)": {
      textAlign: "left",
    },
  },
  artistInfo: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    columnGap: tokens.spacingHorizontalXS,
    rowGap: tokens.spacingVerticalXXS,
    flexWrap: "wrap",
    "@media (min-width: 768px)": {
      justifyContent: "flex-start",
      columnGap: tokens.spacingHorizontalS,
    },
  },
  artistAvatarGroup: {
    display: "inline-flex",
    alignItems: "center",
    marginRight: tokens.spacingHorizontalXS,
  },
  artistNames: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexWrap: "wrap",
    columnGap: tokens.spacingHorizontalXXS,
    rowGap: tokens.spacingVerticalXXS,
    "@media (min-width: 768px)": {
      justifyContent: "flex-start",
    },
  },
  artistCredit: {
    display: "inline-flex",
    alignItems: "center",
  },
  artistJoinPhrase: {
    display: "inline-flex",
    alignItems: "center",
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
  },
  artistCreditButton: {
    display: "inline-flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalXS,
    padding: 0,
    border: 0,
    backgroundColor: "transparent",
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
    borderRadius: tokens.borderRadiusSmall,
    ...createFocusOutlineStyle(),
    "&:hover": {
      opacity: 0.8,
    },
  },
  metadata: {
    display: "flex",
    // Mobile: stack the quality badges above the year/track/duration facts so the
    // row never cuts off. Desktop: lay them out inline.
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    columnGap: tokens.spacingHorizontalS,
    rowGap: tokens.spacingVerticalXS,
    flexWrap: "wrap",
    color: tokens.colorNeutralForeground2,
    "@media (min-width: 768px)": {
      flexDirection: "row",
      justifyContent: "flex-start",
      columnGap: tokens.spacingHorizontalM,
      rowGap: tokens.spacingVerticalS,
    },
  },
  metadataBadges: {
    display: "inline-flex",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalXS,
    rowGap: tokens.spacingVerticalXXS,
    flexWrap: "wrap",
    justifyContent: "center",
  },
  metadataFacts: {
    display: "inline-flex",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalS,
    rowGap: tokens.spacingVerticalXXS,
    flexWrap: "wrap",
    justifyContent: "center",
  },
  metadataSeparator: {
    width: "4px",
    height: "4px",
    flexShrink: 0,
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: tokens.colorNeutralForeground2,
  },
  metaAttribution: {
    marginTop: tokens.spacingVerticalXS,
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
  },
  sectionHeader: {
    marginBottom: tokens.spacingVerticalM,
  },
  trackListTabs: {
    width: "max-content",
    minWidth: "100%",
    overflow: "visible",
    "& [role='tab']": {
      flexShrink: 0,
      maxWidth: "min(260px, 72vw)",
    },
    "& .fui-Tab__content, & .fui-Tab__content--reserved-space": {
      display: "block",
      minWidth: 0,
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
  },
  trackListTabsScroller: {
    width: "100%",
    maxWidth: "100%",
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
    scrollBehavior: "smooth",
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalXS}`,
    margin: `-${tokens.spacingVerticalXS} -${tokens.spacingHorizontalXS}`,
  },
  /** Horizontal scroll for associated videos (matches artist page carousel). */
  videoCarousel: {
    display: "flex",
    gap: tokens.spacingHorizontalS,
    overflowX: "auto",
    scrollBehavior: "smooth",
    paddingBottom: tokens.spacingVerticalS,
    scrollSnapType: "x mandatory",
    "& > *": {
      scrollSnapAlign: "start",
      width: `calc((100% - 2 * ${tokens.spacingHorizontalS}) / 3)`,
      flexShrink: 0,
    },
    "@media (min-width: 640px)": {
      gap: tokens.spacingHorizontalM,
      "& > *": {
        width: `calc((100% - 3 * ${tokens.spacingHorizontalM}) / 4)`,
      },
    },
    "@media (min-width: 900px)": {
      "& > *": {
        width: `calc((100% - 5 * ${tokens.spacingHorizontalM}) / 6)`,
      },
    },
    scrollbarWidth: "none",
    "&::-webkit-scrollbar": {
      display: "none",
    },
  },
  /** Grid when artist view preference is "grid". */
  videoGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gap: tokens.spacingHorizontalS,
    width: "100%",
    "@media (min-width: 640px)": {
      gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
      gap: tokens.spacingHorizontalM,
    },
    "@media (min-width: 900px)": {
      gridTemplateColumns: "repeat(6, minmax(0, 1fr))",
    },
  },
  videoCardAnchor: {
    minWidth: 0,
    scrollMarginTop: "96px",
  },
  playIcon: {
    width: "32px",
    height: "32px",
    color: tokens.colorNeutralForeground3,
  },
  sectionSpacing: {
    marginTop: tokens.spacingVerticalXXL,
  },
  trackListLoading: {
    minHeight: "220px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  trackArtistText: {
    color: tokens.colorNeutralForeground2,
  },
  mobileTrackMeta: {
    color: tokens.colorNeutralForeground2,
  },
  trackSubInfo: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
  },
  trackArtistSeparator: {
    color: tokens.colorNeutralForeground2,
  },
  trackDurationText: {
    color: tokens.colorNeutralForeground2,
  },
  albumFilesCard: {
    padding: tokens.spacingHorizontalM,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStrokeAlpha2}`,
  },
  albumFilesHeader: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
  },
  lockColorRed: {
    color: tokens.colorPaletteRedForeground1,
  },
});

/* ── Album overflow helpers ─────────────────────────────────── */

const EMPTY_ALBUM_TRACKS: AlbumTrack[] = [];
const EMPTY_ASSOCIATED_VIDEOS: AlbumAssociatedVideo[] = [];

const AlbumPage = () => {
  const styles = useStyles();
  const cardStyles = useCardStyles();
  const { albumId } = useParams<{ albumId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { toggleMonitor, isTogglingMonitor } = useMonitoring();
  const { downloadingTracks, handleDownloadTrack } = useTrackQueueActions();
  const { playingTrackId, toggle: togglePlayback } = usePlayer();

  const [downloadingAlbum, setDownloadingAlbum] = useState(false);
  const [reviewExpanded, setReviewExpanded] = useState(false);
  const [coverInfoOpen, setCoverInfoOpen] = useState(false);
  const [coverImageFailed, setCoverImageFailed] = useState(false);
  // Same carousel/grid preference as the artist page video list.
  const [videoViewMode] = useState<ArtistViewMode>(() => readArtistViewMode());
  const [renamePreviewOpen, setRenamePreviewOpen] = useState(false);
  const [renamePreviewItems, setRenamePreviewItems] = useState<RenamePreviewItem[]>([]);
  const [renameApplying, setRenameApplying] = useState(false);
  const [retagPreviewOpen, setRetagPreviewOpen] = useState(false);
  const [retagPreviewItems, setRetagPreviewItems] = useState<RetagPreviewItem[]>([]);
  const [retagApplying, setRetagApplying] = useState(false);
  const [deleteFilesOpen, setDeleteFilesOpen] = useState(false);
  const [deleteFilesUnmonitor, setDeleteFilesUnmonitor] = useState(false);
  const [deleteFilesApplying, setDeleteFilesApplying] = useState(false);
  const [stripTagsOpen, setStripTagsOpen] = useState(false);
  const [stripTagsApplying, setStripTagsApplying] = useState(false);
  const [pendingSelectionKey, setPendingSelectionKey] = useState<string | null>(null);
  const [editionsDialogOpen, setEditionsDialogOpen] = useState(false);
  const handledTrackScrollKeyRef = useRef<string | null>(null);
  const associatedVideoCarouselRef = useHorizontalScrollRestore(
    `album:${albumId || "unknown"}:associated-videos`,
  );

  const { data: pageData, isLoading: loading, isAvailabilityLoading, error, refetch } = useAlbumPage(albumId);
  const album = pageData?.album ?? null;
  const tracks = pageData?.tracks ?? EMPTY_ALBUM_TRACKS;
  const associatedVideos = pageData?.associatedVideos ?? EMPTY_ASSOCIATED_VIDEOS;
  const initialTrackListEditionId = pageData?.initialTrackListEditionId ?? null;
  const { data: activity } = useQuery({
    queryKey: ['artist-activity', album?.artist_id],
    queryFn: ({ signal }) => album?.artist_id
      ? api.getArtistActivity(album.artist_id, { signal, timeoutMs: 8_000 })
      : null,
    enabled: Boolean(album?.artist_id) && !loading && !error,
    refetchOnWindowFocus: false,
    staleTime: 10_000,
    retry: 1,
  }) as { data: { scanning?: boolean; curating?: boolean; downloading?: boolean; libraryScan?: boolean; totalActive?: number } | null };
  const releaseAvailability = pageData?.releaseAvailability ?? null;
  const artistImage = pageData?.artistImage ?? undefined;

  /**
   * The track-list tabs, resolved by `/page` from canonical acquisition units.
   *
   * The API collapses equivalent sets and nested subsets to one product (strip
   * hidden when ≤1) and marks exactly one tab as the list that opens first;
   * this page only labels and orders them. Availability may enrich the page
   * with offers and plans, but it must never decide which lists exist — an
   * Album stays fully navigable while availability is still loading, and it
   * survives availability failing outright.
   *
   * Track rows still attach stereo + spatial plan badges via recording identity.
   */
  const trackListTabs = useMemo(
    () => resolveTrackListTabPresentation(pageData?.trackListTabs, album?.title),
    [album?.title, pageData?.trackListTabs],
  );

  const defaultTabEditionId = defaultTrackListEditionId(trackListTabs);
  const [selectedTabEditionId, setSelectedTabEditionId] = useState<number | null>(null);
  const activeTabEditionId = trackListTabs.some((tab) => tab.editionId === selectedTabEditionId)
    ? selectedTabEditionId
    : defaultTabEditionId;

  // Only fetched when switching to a non-initial edition tab; the initial tab
  // uses the tracks array directly from the /page payload.
  const editionTracksQuery = useQuery({
    queryKey: ['albumPage', albumId, 'editionTracks', activeTabEditionId],
    queryFn: ({ signal }) => albumId && activeTabEditionId != null
      ? api.getAlbumEditionTracks(albumId, activeTabEditionId, { signal, timeoutMs: 15_000 })
      : Promise.resolve(EMPTY_ALBUM_TRACKS),
    enabled: Boolean(albumId) && activeTabEditionId != null && activeTabEditionId !== initialTrackListEditionId,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
    retry: 1,
  });

  const activeTabLabel = trackListTabs
    .find((tab) => tab.editionId === activeTabEditionId)?.label ?? "selected edition";
  const isEditionTrackListLoading = activeTabEditionId != null
    && activeTabEditionId !== initialTrackListEditionId
    && editionTracksQuery.isPending;
  const editionTrackListError = activeTabEditionId != null
    && activeTabEditionId !== initialTrackListEditionId
    && editionTracksQuery.error
      ? editionTracksQuery.error instanceof Error
        ? editionTracksQuery.error
        : new Error("The selected edition's tracks could not be loaded.")
      : null;

  // A selected Edition owns this section completely.
  const visibleTracks = activeTabEditionId != null && activeTabEditionId !== initialTrackListEditionId
    ? (editionTracksQuery.data ?? EMPTY_ALBUM_TRACKS)
    : tracks;

  const tracksWithAssociatedVideos = useMemo(() => {
    const tracks = visibleTracks;
    if (associatedVideos.length === 0) return tracks;
    const videoByTrackMbid = new Map<string, string>();
    const videoByAudioRecordingMbid = new Map<string, string>();
    for (const video of associatedVideos) {
      const videoId = String(video.id || "").trim();
      if (!videoId) continue;
      const trackMbid = String(video.track_mbid || "").trim();
      if (trackMbid && !videoByTrackMbid.has(trackMbid)) {
        videoByTrackMbid.set(trackMbid, videoId);
      }
      const audioMbid = String(video.audio_recording_mbid || "").trim();
      if (audioMbid && !videoByAudioRecordingMbid.has(audioMbid)) {
        videoByAudioRecordingMbid.set(audioMbid, videoId);
      }
    }
    return tracks.map((track) => {
      const byTrack = videoByTrackMbid.get(String(track.musicbrainz_track_id || "").trim());
      const byRecording = videoByAudioRecordingMbid.get(String(track.musicbrainz_recording_id || "").trim());
      const associatedVideoId = byTrack || byRecording || null;
      if (!associatedVideoId) return track;
      return { ...track, associated_video_id: associatedVideoId };
    });
  }, [associatedVideos, visibleTracks]);

  const scrollToAssociatedVideo = useCallback((videoId: string) => {
    const elementId = albumAssociatedVideoElementId(videoId);
    const escapeId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(elementId)
      : elementId.replace(/([\\"])/g, "\\$1");
    const target = document.getElementById(elementId)
      ?? document.querySelector<HTMLElement>(`#${escapeId}`);
    if (target) {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    navigate(`/video/${videoId}`);
  }, [navigate]);

  const albumArtists = album?.album_artists?.length
    ? album.album_artists
    : album
      ? [{
          id: album.artist_id,
          name: album.artist_name,
          join_phrase: "",
          picture: artistImage,
        }]
      : [];
  const albumCanonicalArtworkUrl = album ? mediaCoverSrc(album) : null;
  const albumArtworkUrl = album
    ? (albumCanonicalArtworkUrl && !coverImageFailed ? albumCanonicalArtworkUrl : null)
    : undefined;
  useArtworkBrandColor({
    artworkUrl: albumArtworkUrl,
    brandKeyColor: album?.vibrant_color ?? null,
    // MusicBrainz-canonical albums have no provider vibrant_color, so derive
    // the accent from the cover like the artist/video pages do — otherwise
    // brand-driven UI (seekbar, buttons) stays on the default orange while
    // UltraBlur already shows the artwork tint.
    deriveBrandFromArtwork: true,
  });
  const { heroProps: ultraBlurHeroProps } = useUltraBlurHero(albumArtworkUrl);

  useEffect(() => {
    setCoverImageFailed(false);
  }, [albumCanonicalArtworkUrl]);

  const isMonitored = !!album?.is_monitored;
  const isLocked = !!album?.monitored_lock;
  /**
   * Header pills come from the *executing* acquisition plan per library slot
   * (one quality badge each), not every raw provider-release quality variant.
   * Availability supplies composition + every provider album id a composite uses.
   */
  const headerPlanOffers = useMemo((): ProviderQualityOffer[] => {
    if (!album) return [];
    const offers: ProviderQualityOffer[] = [];
    const pushFromPlan = (
      slot: "stereo" | "spatial",
      libraryNameHint: RegExp,
      fallback: {
        quality?: string | null;
        provider?: string | null;
        providerAlbumId?: string | null;
        providerUrl?: string | null;
        matchStatus?: string | null;
        releaseMbid?: string | null;
      },
    ) => {
      const library = releaseAvailability?.libraries.find((candidate) =>
        libraryNameHint.test(candidate.name)
        || (slot === "spatial"
          ? candidate.allowedSourceFormats.includes("spatial")
            && !candidate.allowedSourceFormats.some((q) => q !== "spatial" && q !== "video")
          : candidate.allowedSourceFormats.some((q) =>
            q === "lossless" || q === "hires-lossless" || q === "lossy")));
      const selection = library?.selections.find((entry) => entry.monitored && entry.representative)
        ?? library?.selections.find((entry) => entry.monitored && entry.plan);
      const plan = selection?.plan ?? null;
      const release = releaseAvailability?.releases.find(
        (candidate) => candidate.id === selection?.editionId,
      );
      if (plan && release) {
        const sourceOffers = plan.providerEditionMatchIds
          .map((matchId) => release.offers.find((offer) => offer.providerEditionMatchId === matchId))
          .filter((offer): offer is NonNullable<typeof offer> => Boolean(offer));
        const albumIds = sourceOffers
          .map((offer) => String(offer.providerId || "").trim())
          .filter(Boolean);
        const primary = sourceOffers.find(
          (offer) => offer.providerEditionMatchId === plan.primaryProviderEditionMatchId,
        ) ?? sourceOffers[0];
        // The badge names what this plan will acquire, so it reads the plan's
        // own display quality (resolved from the variant each planned track
        // selected). Scanning every variant published on the source offers
        // would badge a stereo plan as Atmos whenever the provider also sells
        // an Atmos stream of the same album.
        const quality = acquisitionPlanDisplayQuality({
          qualityTier: plan.qualityTier,
          displayQuality: plan.displayQuality,
          provider: plan.provider,
        }) || fallback.quality || "LOSSLESS";
        const isComposite = plan.composition === "composite" || albumIds.length > 1;
        offers.push({
          slot,
          quality,
          provider: plan.provider,
          matchStatus: "verified",
          matchKind: isComposite ? "composite" : "direct",
          coverageSummary: formatAcquisitionPlanCoverageSummary({
            composition: isComposite ? "composite" : "single_source",
            relation: primary?.relation ?? null,
            coverage: plan.coverage,
            targetTrackCount: plan.targetTrackCount || plan.coverage,
          }),
          providerAlbumId: albumIds.join(";") || fallback.providerAlbumId || null,
          providerAlbumIds: albumIds.length > 0
            ? albumIds
            : (fallback.providerAlbumId ? [fallback.providerAlbumId] : []),
          providerUrl: primary?.providerUrl ?? fallback.providerUrl ?? null,
          selectedReleaseMbid: release.mbid || fallback.releaseMbid || null,
          explicit: plan.explicitContent === "explicit"
            ? true
            : plan.explicitContent === "clean"
              ? false
              : null,
        });
        return;
      }
      if (fallback.providerAlbumId || fallback.quality) {
        offers.push({
          slot,
          quality: fallback.quality,
          provider: fallback.provider,
          matchStatus: fallback.matchStatus,
          matchKind: "direct",
          coverageSummary: formatAcquisitionPlanCoverageSummary({
            composition: "single_source",
            relation: "exact",
            coverage: 1,
            targetTrackCount: 1,
          }),
          providerAlbumId: fallback.providerAlbumId,
          providerAlbumIds: fallback.providerAlbumId ? [fallback.providerAlbumId] : [],
          providerUrl: fallback.providerUrl,
          selectedReleaseMbid: fallback.releaseMbid,
        });
      }
    };

    pushFromPlan("stereo", /stereo/i, {
      quality: album.stereo_quality || album.quality,
      provider: album.stereo_provider || album.selected_provider,
      providerAlbumId: album.stereo_provider_id,
      providerUrl: album.stereo_provider_url,
      matchStatus: album.stereo_match_status,
      releaseMbid: album.stereo_release_mbid || album.selected_release_mbid,
    });
    if (album.spatial_provider_id || album.spatial_quality) {
      pushFromPlan("spatial", /spatial/i, {
        quality: album.spatial_quality || "DOLBY_ATMOS",
        provider: album.spatial_provider || album.selected_provider,
        providerAlbumId: album.spatial_provider_id,
        providerUrl: album.spatial_provider_url,
        matchStatus: album.spatial_match_status,
        releaseMbid: album.spatial_release_mbid || album.selected_release_mbid,
      });
    }
    return offers;
  }, [album, releaseAvailability]);

  const hasStereoOffer = headerPlanOffers.some((offer) => offer.slot === "stereo")
    || Boolean(album?.stereo_provider_id);
  const hasSpatialOffer = headerPlanOffers.some((offer) => offer.slot === "spatial")
    || Boolean(album?.spatial_provider_id);
  const hasAnyProviderOffer = headerPlanOffers.length > 0 || hasStereoOffer || hasSpatialOffer;
  const pendingSelectedOffer = releaseAvailability?.libraries.flatMap((library) => library.selections)
    .find((selection) => selection.monitored && selection.plan && selection.plan.state !== "current")?.plan;
  const missingOfferDescription = pendingSelectedOffer
    ? pendingSelectedOffer.state === "stale" ? "Selected offer needs refreshing" : "Selected offer is unavailable"
    : "No provider offer selected";
  /**
   * Every monitored edition the download action will queue a plan for.
   *
   * The header describes one edition per library — the representative — but the
   * download queues every monitored edition's plan across every enabled
   * library. On an album monitored as two editions that reads as "I pressed
   * download and got one version", because the header only ever described one
   * of them. The action is not tab-sensitive and never was; naming the count is
   * what makes it honest.
   */
  const queuedEditions = useMemo(() => {
    const byEdition = new Map<number, string>();
    for (const library of releaseAvailability?.libraries ?? []) {
      for (const selection of library.selections) {
        if (!selection.monitored || !selection.plan) continue;
        const release = releaseAvailability?.releases.find(
          (candidate) => candidate.id === selection.editionId,
        );
        if (release && !byEdition.has(selection.editionId)) {
          byEdition.set(selection.editionId, release.title || "Edition");
        }
      }
    }
    return [...byEdition.values()];
  }, [releaseAvailability]);
  const downloadButtonLabel = downloadingAlbum ? "Adding..." : queuedEditions.length > 1 ? `Download ${queuedEditions.length} editions` : "Download";
  const downloadScopeDescription = queuedEditions.length > 1
    ? `Download all ${queuedEditions.length} monitored editions`
    : "Download the monitored edition";
  const headerQualityBadges = useMemo(() => {
    const badges: Array<{ key: string; quality: string }> = [];
    for (const offer of headerPlanOffers) {
      if (offer.quality && !badges.some((badge) => badge.quality === offer.quality)) {
        badges.push({ key: offer.slot, quality: offer.quality });
      }
    }
    if (badges.length === 0 && album?.quality) {
      badges.push({ key: "primary", quality: album.quality });
    }
    return badges;
  }, [album?.quality, headerPlanOffers]);

  const renderAlbumArtists = () => {
    if (albumArtists.length > 1) {
      return (
        <>
          <AvatarGroup
            aria-label={albumArtists.map((artist) => artist.name).join(", ")}
            className={styles.artistAvatarGroup}
            layout="stack"
            size={24}
          >
            {albumArtists.map((artist, index) => (
              <AvatarGroupItem
                key={`${artist.id || artist.name}-${index}`}
                name={artist.name}
                image={artist.picture || artist.cover_image_url
                  ? { src: artist.picture || artist.cover_image_url || undefined }
                  : undefined}
              />
            ))}
          </AvatarGroup>
          <span className={styles.artistNames}>
            {albumArtists.map((artist, index) => (
              <Fragment key={`${artist.id || artist.name}-name-${index}`}>
                {artist.id ? (
                  <button
                    type="button"
                    className={styles.artistCreditButton}
                    onClick={() => navigate(`/artist/${artist.id}`)}
                  >
                    {artist.name}
                  </button>
                ) : (
                  <Text size={300}>{artist.name}</Text>
                )}
                {artist.join_phrase ? (
                  <Text size={300} className={styles.artistJoinPhrase}>
                    {artist.join_phrase}
                  </Text>
                ) : null}
              </Fragment>
            ))}
          </span>
        </>
      );
    }

    return albumArtists.map((artist) => (
      <Fragment key={artist.id || artist.name}>
        <span className={styles.artistCredit}>
          <ArtistPersona
            artistId={artist.id}
            artistName={artist.name}
            avatarUrl={artist.picture || artist.cover_image_url || undefined}
          />
        </span>
        {artist.join_phrase ? (
          <Text size={300} className={styles.artistJoinPhrase}>
            {artist.join_phrase}
          </Text>
        ) : null}
      </Fragment>
    ));
  };

  // App-wide ScrollRestoration owns window scroll (POP restore / PUSH top).

  useLayoutEffect(() => {
    if (!albumId || loading) {
      return;
    }

    const focusTrackId = getAlbumRouteTrackTarget(location.state);
    if (!focusTrackId) {
      return;
    }

    const scrollKey = `${location.key}:${albumId}:${focusTrackId}`;
    if (handledTrackScrollKeyRef.current === scrollKey) {
      return;
    }

    let animationFrameId = 0;
    let cancelled = false;
    let attempts = 0;

    const findTrackRow = () => {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return document.querySelector<HTMLElement>(`[data-album-track-id="${CSS.escape(focusTrackId)}"]`);
      }

      return document.querySelector<HTMLElement>(`[data-album-track-id="${focusTrackId.replace(/([\\"])/g, "\\$1")}"]`);
    };

    const scrollToTrack = () => {
      if (cancelled) {
        return;
      }

      const trackRow = findTrackRow();
      if (trackRow) {
        handledTrackScrollKeyRef.current = scrollKey;
        trackRow.scrollIntoView({ block: "center", behavior: "auto" });
        return;
      }

      attempts += 1;
      if (attempts < 12) {
        animationFrameId = window.requestAnimationFrame(scrollToTrack);
      }
    };

    animationFrameId = window.requestAnimationFrame(scrollToTrack);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(animationFrameId);
    };
  }, [albumId, loading, location.key, location.state, tracks.length]);

  const updateAlbumPageCache = useCallback((updater: (current: Omit<AlbumPageData, "releaseAvailability">) => Omit<AlbumPageData, "releaseAvailability">) => {
    if (!albumId) {
      return;
    }

    queryClient.setQueryData<Omit<AlbumPageData, "releaseAvailability"> | undefined>(
      albumPageQueryKey(albumId),
      (current) => {
        if (!current) {
          return current;
        }

        return updater(current);
      },
    );
  }, [albumId, queryClient]);

  const handleToggleMonitor = () => {
    if (!album) return;
    toggleMonitor({ id: album.id, type: 'album', currentStatus: isMonitored });
    updateAlbumPageCache((current) => ({
      ...current,
      album: { ...current.album, is_monitored: !isMonitored },
    }));
    dispatchLibraryUpdated();
  };

  const handleBackToAutomatic = async () => {
    if (!album) return;
    await api.revertAlbumToAutomatic(album.id);
    updateAlbumPageCache((current) => ({
      ...current,
      album: {
        ...current.album,
        monitored_lock: false,
        decision_label: null,
        decision_action: null,
      },
    }));
    dispatchLibraryUpdated();
  };

  const monitorAction = getAlbumMonitorActionPresentation({
    isLocked,
    isMonitored,
    isPending: isTogglingMonitor,
  });

  const librarySelectionMutation = useMutation({
    mutationFn: async ({
      libraryId,
      editionId,
      providerEditionMatchId,
    }: {
      libraryId: number;
      editionId: number;
      providerEditionMatchId: number;
    }) => api.setAlbumLibraryRelease(
      albumId!,
      libraryId,
      editionId,
      providerEditionMatchId,
    ),
    onSuccess: async (releaseAvailability) => {
      queryClient.setQueryData(
        albumReleaseAvailabilityQueryKey(albumId),
        releaseAvailability,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: albumPageQueryKey(albumId) }),
        queryClient.invalidateQueries({ queryKey: albumReleaseAvailabilityQueryKey(albumId) }),
      ]);
      dispatchLibraryUpdated();
      toast({
        title: "Release selection updated",
        description: "The selected provider offer has been switched for this library.",
      });
    },
    onError: (mutationError) => {
      toast({
        title: "Failed to switch release",
        description: mutationError instanceof Error ? mutationError.message : "Please try again",
        variant: "destructive",
      });
    },
    onSettled: () => {
      setPendingSelectionKey(null);
    },
  });

  const handleSelectReleaseForLibrary = useCallback((
    libraryId: number,
    editionId: number,
    providerEditionMatchId: number,
  ) => {
    if (!albumId) {
      return;
    }

    setPendingSelectionKey(`${libraryId}:${editionId}:${providerEditionMatchId}`);
    librarySelectionMutation.mutate({
      libraryId,
      editionId,
      providerEditionMatchId,
    });
  }, [albumId, librarySelectionMutation]);

  const libraryPlanMutation = useMutation({
    mutationFn: async ({
      libraryId,
      editionId,
      planKey,
      mode,
    }: {
      libraryId: number;
      editionId: number;
      planKey: string | null;
      mode?: "exclusive" | "additive";
    }) => (planKey == null
      ? api.revertAlbumLibraryPlan(albumId!, libraryId, editionId)
      : api.setAlbumLibraryPlan(
        albumId!,
        libraryId,
        editionId,
        planKey,
        mode ?? "exclusive",
      )),
    onSuccess: async (releaseAvailability, variables) => {
      queryClient.setQueryData(
        albumReleaseAvailabilityQueryKey(albumId),
        releaseAvailability,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: albumPageQueryKey(albumId) }),
        queryClient.invalidateQueries({ queryKey: albumReleaseAvailabilityQueryKey(albumId) }),
      ]);
      dispatchLibraryUpdated();
      const additive = variables.mode === "additive";
      toast({
        title: variables.planKey == null
          ? "Acquisition plan set to automatic"
          : additive
            ? "Edition monitored alongside others"
            : "Edition and offer selected",
        description: variables.planKey == null
          ? "The planner will choose the best plan for this library again."
          : additive
            ? "This edition is now monitored for this library without changing other editions."
            : "This library now monitors only this edition and acquires it with the selected offer.",
      });
    },
    onError: (mutationError) => {
      toast({
        title: "Failed to change acquisition plan",
        description: mutationError instanceof Error ? mutationError.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const handleSelectPlanForLibrary = useCallback((
    libraryId: number,
    editionId: number,
    planKey: string,
    mode: "exclusive" | "additive" = "exclusive",
  ) => {
    if (!albumId) return;
    libraryPlanMutation.mutate({ libraryId, editionId, planKey, mode });
  }, [albumId, libraryPlanMutation]);

  const editionMonitoringMutation = useMutation({
    mutationFn: async ({
      libraryId,
      editionId,
    }: {
      libraryId: number;
      editionId: number;
    }) => api.removeAlbumLibraryEdition(albumId!, libraryId, editionId),
    onSuccess: async (releaseAvailability) => {
      queryClient.setQueryData(
        albumReleaseAvailabilityQueryKey(albumId),
        releaseAvailability,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: albumPageQueryKey(albumId) }),
        queryClient.invalidateQueries({ queryKey: albumReleaseAvailabilityQueryKey(albumId) }),
      ]);
      dispatchLibraryUpdated();
      toast({
        title: "Edition no longer monitored",
        description: "Automatic monitoring for this edition has been disabled.",
      });
    },
    onError: (mutationError) => {
      toast({
        title: "Failed to change monitored editions",
        description: mutationError instanceof Error ? mutationError.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const handleRemoveEditionForLibrary = useCallback((libraryId: number, editionId: number) => {
    if (!albumId) return;
    editionMonitoringMutation.mutate({ libraryId, editionId });
  }, [albumId, editionMonitoringMutation]);

  const handleRevertPlanForLibrary = useCallback((
    libraryId: number,
    editionId: number,
  ) => {
    if (!albumId) return;
    libraryPlanMutation.mutate({ libraryId, editionId, planKey: null });
  }, [albumId, libraryPlanMutation]);

  const representativeMutation = useMutation({
    mutationFn: async ({
      libraryId,
      editionId,
    }: {
      libraryId: number;
      editionId: number;
    }) => api.setAlbumLibraryRepresentative(albumId!, libraryId, editionId),
    onSuccess: async (releaseAvailability) => {
      queryClient.setQueryData(
        albumReleaseAvailabilityQueryKey(albumId),
        releaseAvailability,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: albumPageQueryKey(albumId) }),
        queryClient.invalidateQueries({ queryKey: albumReleaseAvailabilityQueryKey(albumId) }),
      ]);
      dispatchLibraryUpdated();
      toast({
        title: "Primary edition updated",
        description: "This edition is now the Primary edition for the library.",
      });
    },
    onError: (mutationError) => {
      toast({
        title: "Failed to set Primary edition",
        description: mutationError instanceof Error ? mutationError.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const handleSetRepresentativeForLibrary = useCallback((libraryId: number, editionId: number) => {
    if (!albumId) return;
    representativeMutation.mutate({ libraryId, editionId });
  }, [albumId, representativeMutation]);

  const handleDownloadAlbum = async (slot?: 'stereo' | 'spatial') => {
    if (!album || !hasAnyProviderOffer) return;
    setDownloadingAlbum(true);
    try {
      await api.addAlbum(album.id, slot ? { slot } : undefined);
      const slotLabel = slot === 'spatial' ? 'spatial audio' : slot === 'stereo' ? 'stereo' : hasStereoOffer && hasSpatialOffer ? 'stereo and spatial audio' : 'selected';
      // Name the editions rather than only the album: the queue covers every
      // monitored edition, which is not obvious from a header that describes one.
      const editionLabel = queuedEditions.length > 1
        ? ` — ${queuedEditions.length} editions: ${queuedEditions.join(', ')}`
        : '';
      toast({
        title: "Album added to queue",
        description: `${album.title} (${slotLabel})${editionLabel} will be downloaded shortly`,
      });
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ["queue"] }),
        queryClient.invalidateQueries({ queryKey: ["queueDetails"] }),
        queryClient.refetchQueries({ queryKey: ["queue"] }),
        queryClient.refetchQueries({ queryKey: ["queueDetails"] }),
      ]);
      dispatchLibraryUpdated();
      dispatchActivityRefresh();
    } catch (error) {
      console.error("Error adding album to queue:", error);
      toast({
        title: "Failed to add to queue",
        description: error instanceof Error ? error.message : "Please try again",
        variant: "destructive",
      });
    } finally {
      setDownloadingAlbum(false);
    }
  };

  const handleDownloadPrimary = () => {
    if (hasStereoOffer && hasSpatialOffer) {
      void handleDownloadAlbum();
      return;
    }
    if (hasSpatialOffer) {
      void handleDownloadAlbum('spatial');
      return;
    }
    void handleDownloadAlbum('stereo');
  };

  const openRenamePreview = async () => {
    if (!albumId) return;
    setRenameApplying(true);
    try {
      const response = await api.getLibraryRenamePreview({ albumId, editionId: activeTabEditionId ?? undefined, limit: 1000 }) as { items: RenamePreviewItem[] };
      const items = response.items.filter((item) => item.missing || item.conflict || item.needs_rename || item.drop_duplicate);
      setRenamePreviewItems(items);
      setRenamePreviewOpen(true);
    } catch (error) {
      toast({
        title: "Rename preview failed",
        description: error instanceof Error ? error.message : "Could not load the album rename preview.",
        variant: "destructive",
      });
    } finally {
      setRenameApplying(false);
    }
  };

  const handleApplyRenames = async (ids: number[]) => {
    if (!albumId) return;
    setRenameApplying(true);
    try {
      const result: any = await api.applyLibraryRenames(ids.length > 0 ? { ids } : { applyAll: true, albumId, editionId: activeTabEditionId ?? undefined });
      toast({
        title: "Rename queued",
        description: result?.message || "Queued album file renaming.",
      });
      setRenamePreviewOpen(false);
      dispatchActivityRefresh();
      dispatchLibraryUpdated();
    } catch (error) {
      toast({
        title: "Failed to queue rename",
        description: error instanceof Error ? error.message : "Could not queue album file renaming.",
        variant: "destructive",
      });
    } finally {
      setRenameApplying(false);
    }
  };

  const openRetagPreview = async () => {
    if (!albumId) return;
    setRetagApplying(true);
    try {
      const response = await api.getRetagPreview({ albumId, editionId: activeTabEditionId ?? undefined, limit: 1000 }) as { items: RetagPreviewItem[] };
      setRetagPreviewItems(response.items);
      setRetagPreviewOpen(true);
    } catch (error) {
      toast({
        title: "Retag preview failed",
        description: error instanceof Error ? error.message : "Could not load the album retag preview.",
        variant: "destructive",
      });
    } finally {
      setRetagApplying(false);
    }
  };

  const handleApplyRetags = async (ids: number[]) => {
    if (!albumId) return;
    setRetagApplying(true);
    try {
      const result: any = await api.applyRetags(ids.length > 0 ? { ids } : { applyAll: true, albumId, editionId: activeTabEditionId ?? undefined });
      toast({
        title: "Retag queued",
        description: result?.message || "Queued album metadata tag writing.",
      });
      setRetagPreviewOpen(false);
      dispatchActivityRefresh();
      dispatchLibraryUpdated();
    } catch (error) {
      toast({
        title: "Failed to queue retag",
        description: error instanceof Error ? error.message : "Could not queue album metadata tag writing.",
        variant: "destructive",
      });
    } finally {
      setRetagApplying(false);
    }
  };

  const handleDeleteAlbumFiles = async () => {
    if (!albumId) return;
    setDeleteFilesApplying(true);
    try {
      const result: any = await api.deleteAlbumFiles(albumId, {
        unmonitor: deleteFilesUnmonitor,
        allLibraries: true,
      });
      toast({
        title: "Album files deleted",
        description: `Removed ${result?.deleted ?? 0} file(s)${result?.unmonitored ? " and unmonitored the album" : ""}.`,
      });
      setDeleteFilesOpen(false);
      setDeleteFilesUnmonitor(false);
      await refetch();
      dispatchLibraryUpdated();
      dispatchActivityRefresh();
    } catch (error) {
      toast({
        title: "Failed to delete album files",
        description: error instanceof Error ? error.message : "Could not delete album files.",
        variant: "destructive",
      });
    } finally {
      setDeleteFilesApplying(false);
    }
  };

  const handleStripAlbumTags = async () => {
    if (!albumId) return;
    setStripTagsApplying(true);
    try {
      const result: any = await api.stripTags({ applyAll: true, albumId });
      toast({
        title: "Strip tags queued",
        description: result?.message || "Queued removing embedded tags from album files.",
      });
      setStripTagsOpen(false);
      dispatchActivityRefresh();
    } catch (error) {
      toast({
        title: "Failed to queue strip tags",
        description: error instanceof Error ? error.message : "Could not queue strip tags.",
        variant: "destructive",
      });
    } finally {
      setStripTagsApplying(false);
    }
  };

  const firstLibraryTrack = visibleTracks.find(isInLibrary);
  const isPlaying = visibleTracks.some((track) => track.id === playingTrackId);
  const playContext = { artistName: album?.artist_name, albumTitle: album?.title, coverUrl: albumArtworkUrl };
  const actions: DetailAction[] = [
    ...(firstLibraryTrack ? [{
      key: "play",
      label: isPlaying ? "Stop" : "Play",
      icon: isPlaying ? <Stop24 /> : <Play24 />,
      primary: !isPlaying,
      onClick: () => {
        const startId = isPlaying && playingTrackId ? playingTrackId : firstLibraryTrack.id;
        togglePlayback(startId, buildPlayQueue(visibleTracks, startId, playContext));
      },
    }] : []),
    {
      key: "monitor",
      label: monitorAction.label,
      icon: <Eye24 />,
      primary: !isMonitored && !firstLibraryTrack,
      tooltip: monitorAction.tooltip,
      disabled: monitorAction.disabled,
      onClick: handleToggleMonitor,
    },
    {
      key: "download",
      label: downloadButtonLabel,
      icon: <ArrowDownload24 />,
      tooltip: hasAnyProviderOffer ? downloadScopeDescription : missingOfferDescription,
      disabled: downloadingAlbum || !hasAnyProviderOffer,
      onClick: handleDownloadPrimary,
    },
  ];

  const menuActions: OverflowAction[] = [
    ...(hasStereoOffer && hasSpatialOffer ? [
      { key: "download-stereo", label: "Download stereo only", icon: <ArrowDownload24 />, disabled: downloadingAlbum, onClick: () => handleDownloadAlbum("stereo") },
      { key: "download-spatial", label: "Download spatial only", icon: <ArrowDownload24 />, disabled: downloadingAlbum, onClick: () => handleDownloadAlbum("spatial") },
    ] : []),
    { key: "rename-files", label: renameApplying ? "Loading rename..." : "Rename files...", icon: <FolderSync24 />, disabled: renameApplying, onClick: openRenamePreview },
    { key: "retag-files", label: retagApplying ? "Loading tags..." : "Write tags...", icon: <Tag24 />, disabled: retagApplying, onClick: openRetagPreview },
    { key: "strip-tags", label: "Strip tags...", icon: <TagDismiss24 />, disabled: stripTagsApplying, onClick: () => setStripTagsOpen(true) },
    { key: "delete-files", label: "Delete files...", icon: <Delete24 />, disabled: deleteFilesApplying, onClick: () => setDeleteFilesOpen(true) },
  ];

  const hasCoverFile = (album?.files || []).some(
    (file: any) => ["cover", "image", "video_cover"].includes(file.file_type),
  );

  /** Open track info dialog */
  const showIngestSkeleton = Boolean(activity?.scanning) && tracks.length === 0;
  // Full-page skeleton only for /page (header + tracks). Release availability
  // is a deferred secondary query (7da677f) — do not hold the page for it;
  // Releases just appear when ready. Delayed gate skips flash on cache hits.
  const showPageSkeleton = useDelayedVisible(loading);

  if (loading && !showPageSkeleton && !showIngestSkeleton) {
    return null;
  }

  if (loading || showIngestSkeleton) {
    return (
      <DetailPageSkeleton
        artShape="rounded"
        content="tracks"
        info="metadata"
        rows={8}
        className={styles.container}
        actionWidths={["104px", "82px", "110px", "88px", "72px"]}
        label={showIngestSkeleton ? "Syncing album tracks from MusicBrainz..." : "Loading album details..."}
      />
    );
  }

  if (isNotFoundError(error) || (!error && !album)) {
    return (
      <div className={styles.stateShell}>
        <h1 className="visually-hidden">Album</h1>
        <NotFoundState title="Album not found" description="This album isn't in your library or the catalog." />
      </div>
    );
  }

  if (error || !album) {
    return (
      <div className={styles.stateShell}>
        <h1 className="visually-hidden">Album</h1>
        <ErrorState
          title="Failed to load album"
          error={error as Error}
          minHeight="320px"
          actions={<Button onClick={() => void refetch()}>Retry</Button>}
        />
      </div>
    );
  }



  return (
    <div className={styles.container}>
        <RenamePreviewDialog
          open={renamePreviewOpen}
          items={renamePreviewItems}
          applying={renameApplying}
          title="Preview Album Rename"
          onOpenChange={setRenamePreviewOpen}
          onApply={handleApplyRenames}
        />
        <RetagPreviewDialog
          open={retagPreviewOpen}
          items={retagPreviewItems}
          applying={retagApplying}
          title="Write Album Tags"
          onOpenChange={setRetagPreviewOpen}
          onApply={handleApplyRetags}
        />
        <Dialog
          open={deleteFilesOpen}
          onOpenChange={(_, data) => {
            if (!data.open && !deleteFilesApplying) {
              setDeleteFilesOpen(false);
              setDeleteFilesUnmonitor(false);
            }
          }}
        >
          <DialogSurface>
            <DialogBody>
              <DialogTitle>Delete album files</DialogTitle>
              <DialogContent>
                Delete imported library files for <strong>{album?.title || "this album"}</strong> from disk
                and remove them from Discogenius tracking. Catalog metadata is kept.
                <div style={{ marginTop: 12 }}>
                  <Checkbox
                    checked={deleteFilesUnmonitor}
                    onChange={(_, data) => setDeleteFilesUnmonitor(Boolean(data.checked))}
                    label="Also unmonitor this album"
                  />
                </div>
              </DialogContent>
              <DialogActions>
                <Button
                  appearance="secondary"
                  disabled={deleteFilesApplying}
                  onClick={() => {
                    setDeleteFilesOpen(false);
                    setDeleteFilesUnmonitor(false);
                  }}
                >
                  Cancel
                </Button>
                <Button appearance="primary" disabled={deleteFilesApplying} onClick={() => void handleDeleteAlbumFiles()}>
                  {deleteFilesApplying ? "Deleting…" : "Delete files"}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
        <Dialog
          open={stripTagsOpen}
          onOpenChange={(_, data) => {
            if (!data.open && !stripTagsApplying) setStripTagsOpen(false);
          }}
        >
          <DialogSurface>
            <DialogBody>
              <DialogTitle>Strip tags</DialogTitle>
              <DialogContent>
                Remove embedded metadata tags from imported audio files for{" "}
                <strong>{album?.title || "this album"}</strong>. Files stay on disk; catalog data is unchanged.
                Use Write Tags afterward if you want Discogenius metadata rewritten.
              </DialogContent>
              <DialogActions>
                <Button appearance="secondary" disabled={stripTagsApplying} onClick={() => setStripTagsOpen(false)}>
                  Cancel
                </Button>
                <Button appearance="primary" disabled={stripTagsApplying} onClick={() => void handleStripAlbumTags()}>
                  {stripTagsApplying ? "Queueing…" : "Strip tags"}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
        <DetailHeader
          artwork={
            <DetailArtwork
              image={albumArtworkUrl
                ? { ...ultraBlurHeroProps, src: albumArtworkUrl, onError: () => setCoverImageFailed(true) }
                : null}
              fallback={<MusicNote224 />}
              onInfo={hasCoverFile ? () => setCoverInfoOpen(true) : undefined}
              infoLabel={`Artwork information for ${album.title}`}
            />
          }
        >
          <div className={styles.titleBlock}>
            <div className={styles.artistInfo}>
              {renderAlbumArtists()}
            </div>
            <Title1 as="h1" className={styles.albumTitle}>{album.title}</Title1>
          </div>

          <div className={styles.metadata}>
            {/* Provider+quality pills sit in the middle; the year/track/
                duration facts go on the bottom row (column on mobile). */}
            {headerPlanOffers.length > 0 ? (
              <div className={styles.metadataBadges}>
                <ProviderQualityRow
                  size="medium"
                  offers={headerPlanOffers}
                />
              </div>
            ) : headerQualityBadges.length > 0 ? (
              <div className={styles.metadataBadges}>
                {headerQualityBadges.map((badge) => (
                  <QualityBadge key={badge.key} quality={badge.quality} />
                ))}
              </div>
            ) : null}
            <div className={styles.metadataFacts}>
              <Text>{album.release_date ? new Date(album.release_date).getFullYear() : "—"}</Text>
              <div className={styles.metadataSeparator} />
              {/* Counts describe only the edition currently on screen. */}
              {isEditionTrackListLoading ? (
                <Text>Loading tracks…</Text>
              ) : editionTrackListError ? (
                <Text>Tracks unavailable</Text>
              ) : (
                <>
                  <Text>{visibleTracks.length} Tracks</Text>
                  <div className={styles.metadataSeparator} />
                  <Text>
                    {formatDurationSeconds(visibleTracks.reduce((acc, t) => acc + t.duration, 0))}
                  </Text>
                </>
              )}
              {hasSpatialOffer && !hasStereoOffer && (
                <>
                  <div className={styles.metadataSeparator} />
                  <Text weight="semibold">Dolby Atmos only</Text>
                </>
              )}
            </div>
          </div>

          {/* Album Review Section */}
          {(() => {
            const reviewText = (album as any).review ?? (album as any).review_text ?? null;
            const reviewAttribution = formatMetadataAttribution(
              (album as any).review_source,
              (album as any).review_last_updated
            );
            if (!reviewText) return null;

            return (
              <ExpandableMetadataBlock
                content={parseWimpLinks(reviewText, navigate)}
                attribution={reviewAttribution}
                expanded={reviewExpanded}
                onToggle={() => setReviewExpanded(!reviewExpanded)}
                preserveWhitespace
              />
            );
          })()}

          <DetailActions actions={actions} menuActions={menuActions} />
        </DetailHeader>

        {/* Editions Summary Bar */}
        <EditionsSummaryBar
          availability={releaseAvailability}
          isLoading={isAvailabilityLoading}
          decisionLabel={album.decision_label}
          decisionAction={album.decision_action}
          onBackToAutomatic={() => void handleBackToAutomatic()}
          onOpenDialog={() => setEditionsDialogOpen(true)}
        />

        {/* Track List Section */}
        {/* One tab per monitored edition, and only when the API says one list
            cannot show them all. The strip reuses the Queue page's
            TabList so the two read as the same control. */}
        {trackListTabs.length > 1 ? (
          <div className={styles.trackListTabsScroller}>
            <TabList
              className={styles.trackListTabs}
              aria-label="Monitored album editions"
              selectedValue={activeTabEditionId ?? undefined}
              onTabSelect={(_, data) => setSelectedTabEditionId(Number(data.value))}
            >
              {trackListTabs.map((tab) => (
                <Tab
                  key={tab.editionId}
                  value={tab.editionId}
                  title={tab.label}
                  aria-label={tab.label}
                >
                  {tab.compactLabel}
                </Tab>
              ))}
            </TabList>
          </div>
        ) : null}
        {isEditionTrackListLoading ? (
          <div className={styles.trackListLoading}>
            <Spinner label={`Loading tracks for ${activeTabLabel}…`} />
          </div>
        ) : editionTrackListError ? (
          <ErrorState
            title={`Couldn’t load ${activeTabLabel}`}
            error={editionTrackListError}
            minHeight="220px"
            actions={(
              <Button appearance="primary" onClick={() => void editionTracksQuery.refetch()}>
                Try again
              </Button>
            )}
          />
        ) : tracksWithAssociatedVideos.length === 0 ? (
          <EmptyState
            title="No tracks found"
            description={activeTabEditionId != null
              ? `${activeTabLabel} doesn't have any surfaced tracks yet.`
              : "This album doesn't have any surfaced tracks yet."}
            icon={<MusicNote224 />}
            minHeight="220px"
          />
        ) : (
          <TrackList
            tracks={tracksWithAssociatedVideos}
            showArtist
            showQuality={true}
            showLocalQuality
            showVolumeHeaders
            contextArtistName={album.artist_name}
            contextAlbumTitle={album.title}
            contextCover={albumArtworkUrl}
            onDownloadTrack={handleDownloadTrack}
            onAssociatedVideoClick={(_track, videoId) => scrollToAssociatedVideo(videoId)}
            isTrackDownloading={(track) => downloadingTracks.has(track.id)}
          />
        )}

        {associatedVideos.length > 0 ? (
          <div className={styles.sectionSpacing}>
            <div className={styles.sectionHeader}>
              <Title2 as="h2">Associated videos</Title2>
            </div>
            <div
              ref={videoViewMode === "carousel" ? associatedVideoCarouselRef : undefined}
              className={videoViewMode === "grid" ? styles.videoGrid : styles.videoCarousel}
            >
              {associatedVideos.map((video) => {
                const videoId = String(video.id);
                const trackLabel = formatDescriptiveTrackPosition(video);
                const year = video.release_date ? new Date(video.release_date).getFullYear() : null;
                const placementLabel = video.placement?.mode === "inline"
                  ? "Inline"
                  : video.placement?.mode === "separated"
                    ? "Video library"
                    : null;
                const subtitle = [trackLabel, year || null, placementLabel].filter(Boolean).join(" · ");
                const videoProvider = String(video.provider || "").trim() || null;
                const videoProviderId = String(video.provider_id || "").trim() || null;
                const videoQuality = String(video.quality || "").trim() || null;
                const videoOffers: ProviderQualityOffer[] = (videoProvider || videoQuality)
                  ? [{
                      slot: "video",
                      quality: videoQuality,
                      provider: videoProvider,
                      providerAlbumId: videoProviderId,
                      providerUrl: video.provider_url,
                    }]
                  : [];
                return (
                  <div
                    key={videoId}
                    id={albumAssociatedVideoElementId(videoId)}
                    className={styles.videoCardAnchor}
                  >
                    <MediaCard
                      imageUrl={mediaCoverProxySrc(video)}
                      alt={video.title}
                      title={video.title}
                      subtitle={subtitle || undefined}
                      explicit={video.explicit}
                      qualityBadges={videoOffers.length > 0 ? (
                        <ProviderQualityRow size="small" offers={videoOffers} />
                      ) : undefined}
                      monitored={Boolean(video.is_monitored)}
                      monitoringLocked={Boolean(video.monitored_lock)}
                      videoAspect
                      onClick={() => navigate(`/video/${videoId}`)}
                      placeholder={
                        <div className={cardStyles.placeholderBg}>
                          <Play24 className={styles.playIcon} />
                        </div>
                      }
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Cover Info Dialog */}
        {coverInfoOpen && (() => {
          const coverFiles = (album.files || []).filter(
            (f: any) => f.file_type === 'cover' || f.file_type === 'image' || f.file_type === 'video_cover'
          );
          return (
            <TrackInfoDialog
              open={coverInfoOpen}
              onClose={() => setCoverInfoOpen(false)}
              trackTitle="Album Cover"
              dialogTitle="Artwork Info"
              detailsTitle="Artwork Details"
              artistName={album.artist_name}
              albumTitle={album.title}
              files={coverFiles as TrackFileInfo[]}
            />
          );
        })()}

        {/* Manage Editions & Sources Modal */}
        <ManageEditionsDialog
          open={editionsDialogOpen}
          onClose={() => setEditionsDialogOpen(false)}
          availability={releaseAvailability}
          currentReleaseMbid={album.selected_release_mbid || album.stereo_release_mbid || album.spatial_release_mbid}
          pendingSelectionKey={pendingSelectionKey}
          decisionLabel={album.decision_label}
          decisionAction={album.decision_action}
          onBackToAutomatic={() => void handleBackToAutomatic()}
          onSelect={handleSelectReleaseForLibrary}
          onSelectPlan={handleSelectPlanForLibrary}
          onRevertPlan={handleRevertPlanForLibrary}
          onRemoveEdition={handleRemoveEditionForLibrary}
          onSetRepresentative={handleSetRepresentativeForLibrary}
        />
    </div >
  );
};

export default AlbumPage;
