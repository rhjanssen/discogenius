import type { ReactNode } from "react";
import { Avatar, Button, MessageBar, MessageBarBody, Text, Title2, makeStyles, tokens } from "@fluentui/react-components";
import { Heart24Regular, MusicNote224Regular, TextBulletListSquare24Regular } from "@fluentui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import type { DiscoverAlbumContract, DiscoverArtistContract, SimilarArtistContract } from "@contracts/discover";
import type { PlaylistContract, PlaylistKey, PlaylistShelfKind } from "@contracts/playlists";
import { MediaCard } from "@/components/cards/MediaCard";
import { useGridStyles } from "@/components/cards/cardStyles";
import { PlaylistCoverCollage } from "@/components/PlaylistArtwork";
import { PlaylistTracks } from "@/components/PlaylistTracks";
import { derivePlaylistCovers } from "@/utils/playlistCovers";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { PageLoading } from "@/components/loading/PageLoading";
import { CardGridSkeleton } from "@/components/ui/CardGridSkeleton";
import { PageHeader } from "@/components/ui/PageHeader";
import { useHorizontalScrollRestore } from "@/hooks/useHorizontalScrollRestore";
import { describeRemovedFiles } from "@/hooks/useAlbumMonitoring";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { getAlbumPath } from "@/utils/albumNavigation";
import { mediaCoverProxySrc } from "@/utils/artwork";
import { dispatchActivityRefresh, dispatchLibraryUpdated } from "@/utils/appEvents";
import { AUTOMATIC_ARTIST_LIBRARY_SCOPE } from "@/utils/artistMonitoring";
import { getPlaylistPath } from "@/utils/playlistPath";
import { providerArtworkThumbnailUrl } from "@/utils/providerArtworkThumbnail";
import { formatSourceProviderLabel } from "@/utils/sourceProvider";

const DISCOVER_KEY = "discover";
const POPULAR_TRACKS: PlaylistKey = { provider: "discogenius", category: "mix", listId: "popular-this-week" };
const TRACKS_SHOWN = 10;

const useStyles = makeStyles({
  // The height of the rows it stands for, so the shelves below stay where they are.
  loadingTracks: { minHeight: `${TRACKS_SHOWN * 48}px` },
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalXXL, minWidth: 0 },
  section: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalM, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground2 },
  heading: { display: "flex", alignItems: "end", justifyContent: "space-between", gap: tokens.spacingHorizontalM },
});

/** Refreshes the page's own marks and the rest of the app after a change. */
function useLibraryChange<Item extends { mbid: string }, Result = unknown>(
  change: (item: Item) => Promise<Result>, title: (item: Item) => string, description?: (result: Result) => string | undefined,
) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: change,
    onSuccess: (result, item) => {
      toast({ title: title(item), description: description?.(result) });
      dispatchLibraryUpdated();
      dispatchActivityRefresh();
      return queryClient.invalidateQueries({ queryKey: [DISCOVER_KEY] });
    },
    onError: (error) => toast({ title: "Could not change this", description: error.message, variant: "destructive" }),
  });
}

function Section({ title, description, action, children }: { title: string; description?: string; action?: ReactNode; children: ReactNode }) {
  const styles = useStyles();
  return (
    <section className={styles.section} aria-label={title}>
      <div className={styles.heading}>
        <div>
          <Title2 as="h2" block>{title}</Title2>
          {description ? <Text className={styles.muted}>{description}</Text> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

type ShelfProps<Item> = {
  title: string;
  description?: string;
  items: Item[] | null | undefined;
  isLoading: boolean;
  renderCard: (item: Item) => ReactNode;
};

/** A row of cards. It holds its place while it loads, so the rows below stay where they are. */
function Shelf<Item>({ title, description, items, isLoading, renderCard }: ShelfProps<Item>) {
  const gridStyles = useGridStyles();
  const scrollRef = useHorizontalScrollRestore(`discover:${title}`);
  if (!items?.length && !isLoading) return null;
  return (
    <Section title={title} description={description}>
      {items?.length
        ? <div ref={scrollRef} className={gridStyles.carousel}>{items.map(renderCard)}</div>
        : <CardGridSkeleton layout="carousel" />}
    </Section>
  );
}

type RowProps<Item> = Omit<ShelfProps<Item>, "renderCard">;

function AlbumRow(props: RowProps<DiscoverAlbumContract>) {
  const monitor = useLibraryChange(
    (album: DiscoverAlbumContract) => api.setAlbumMonitored(album.mbid, !album.monitored),
    (album) => `${album.title} is ${album.monitored ? "no longer" : "now"} monitored`,
    describeRemovedFiles,
  );
  return (
    <Shelf
      {...props}
      renderCard={(album) => (
        <MediaCard
          key={album.mbid}
          to={getAlbumPath(album.mbid)}
          imageUrl={mediaCoverProxySrc({ cover: album.cover })}
          alt={album.title}
          title={album.title}
          subtitle={[album.releaseDate, album.artistName].filter(Boolean).join(" · ")}
          monitored={album.monitored}
          onMonitorToggle={() => monitor.mutate(album)}
        />
      )}
    />
  );
}

function ArtistRow(props: RowProps<DiscoverArtistContract | SimilarArtistContract>) {
  const follow = useLibraryChange<DiscoverArtistContract>(
    (artist) => api.monitorArtist(artist.mbid, AUTOMATIC_ARTIST_LIBRARY_SCOPE, artist.name),
    (artist) => `${artist.name} is now monitored`,
  );
  return (
    <Shelf
      {...props}
      renderCard={(artist) => (
        <MediaCard
          key={artist.mbid}
          to={`/artist/${artist.mbid}`}
          imageUrl={`/media-cover/${artist.mbid}/poster-250.jpg`}
          placeholder={<Avatar name={artist.name} size={96} />}
          alt={artist.name}
          title={artist.name}
          subtitle={"similarTo" in artist ? `Like ${artist.similarTo.join(" and ")}` : artist.followed ? "In your library" : undefined}
          monitored={artist.followed}
          onMonitorToggle={artist.followed ? undefined : () => follow.mutate(artist)}
        />
      )}
    />
  );
}

function PlaylistShelfCard({ playlist }: { playlist: PlaylistContract }) {
  const explicitImage = providerArtworkThumbnailUrl(playlist.provider, playlist.image, 320) ?? null;
  const shouldLoadFallback = !explicitImage && playlist.provider === "discogenius";
  const { data: detail } = useQuery({
    queryKey: ["playlists", playlist.provider, playlist.category, playlist.listId],
    queryFn: () => api.getPlaylist(playlist),
    enabled: shouldLoadFallback,
    staleTime: 10 * 60 * 1000,
  });
  const fallbackCovers = shouldLoadFallback ? derivePlaylistCovers(detail?.tracks) : [];
  const defaultIcon = playlist.category === "favorite-tracks" ? <Heart24Regular /> : <TextBulletListSquare24Regular />;
  const imageUrl = explicitImage ?? (fallbackCovers.length > 0 && fallbackCovers.length < 4 ? (mediaCoverProxySrc({ cover: fallbackCovers[0] }, 500) ?? fallbackCovers[0]) : null);
  const placeholder = !explicitImage && fallbackCovers.length >= 4
    ? <PlaylistCoverCollage covers={fallbackCovers} fallback={defaultIcon} />
    : defaultIcon;

  return (
    <MediaCard
      to={getPlaylistPath(playlist)}
      imageUrl={imageUrl}
      placeholder={placeholder}
      alt={playlist.title}
      title={playlist.title}
      subtitle={[
        formatSourceProviderLabel(playlist.provider),
        playlist.trackCount === null ? null : `${playlist.trackCount} ${playlist.trackCount === 1 ? "track" : "tracks"}`,
      ].filter(Boolean).join(" · ")}
    />
  );
}

function PlaylistRow(props: RowProps<PlaylistContract>) {
  return (
    <Shelf
      {...props}
      renderCard={(playlist) => <PlaylistShelfCard key={getPlaylistPath(playlist)} playlist={playlist} />}
    />
  );
}

/** What everybody plays; left out when it cannot be read, as the page says so already. */
function PopularTracks({ isEnabled, isLoading }: { isEnabled: boolean; isLoading: boolean }) {
  const styles = useStyles();
  const navigate = useNavigate();
  const { data, isLoading: areTracksLoading } = useQuery({
    queryKey: ["playlists", POPULAR_TRACKS.provider, POPULAR_TRACKS.category, POPULAR_TRACKS.listId],
    queryFn: () => api.getPlaylist(POPULAR_TRACKS),
    enabled: isEnabled,
  });
  if (!data?.tracks.length && !isLoading && !areTracksLoading) return null;
  return (
    <Section
      title="Popular tracks"
      description="Most played this week on ListenBrainz."
      action={<Button appearance="subtle" onClick={() => navigate(getPlaylistPath(POPULAR_TRACKS))}>Show all</Button>}
    >
      {data ? <PlaylistTracks playlist={data} limit={TRACKS_SHOWN} /> : <PageLoading className={styles.loadingTracks} />}
    </Section>
  );
}

export default function DiscoverPage() {
  const styles = useStyles();
  const followed = useQuery({ queryKey: [DISCOVER_KEY, "followed"], queryFn: () => api.getFollowedReleases() });
  // The server keeps these lists; asking again picks up the switch in Settings at once.
  const popular = useQuery({ queryKey: [DISCOVER_KEY, "popular"], queryFn: () => api.getPopularMusic(), staleTime: 0 });
  const similar = useQuery({ queryKey: [DISCOVER_KEY, "similar-artists"], queryFn: () => api.getSimilarArtists(), staleTime: 0 });
  const following = useQuery({ queryKey: ["playlists", "followed"], queryFn: () => api.getFollowedPlaylists() });
  const available = useQuery({ queryKey: ["playlists", "available"], queryFn: () => api.getAvailablePlaylists() });
  const shelf = (kind: PlaylistShelfKind) => available.data?.shelves.find((candidate) => candidate.kind === kind)?.playlists;
  const silentServices = available.data?.unavailable ?? [];

  const lists = popular.data;
  const popularFailed = popular.isError
    || (lists?.enabled && (lists.freshReleases === null || lists.albums === null || lists.artists === null)) || similar.isError || similar.data?.artists === null;
  const isEmpty = [followed.data?.upcoming, followed.data?.recent, lists?.freshReleases, lists?.albums, lists?.artists, similar.data?.artists, following.data, available.data?.shelves]
    .every((list) => !list?.length);
  const isLoading = followed.isLoading || popular.isLoading || available.isLoading;

  return (
    <div className={styles.page}>
      <PageHeader title="Discover" description="New music from the artists you follow, playlists, and what others play." />
      {followed.isError ? (
        <ErrorState title="New releases unavailable" error={followed.error} actions={<Button onClick={() => void followed.refetch()}>Retry</Button>} />
      ) : null}
      {following.isError || available.isError ? (
        <ErrorState
          title="Playlists unavailable"
          error={following.error ?? available.error}
          actions={<Button onClick={() => { void following.refetch(); void available.refetch(); }}>Retry</Button>}
        />
      ) : null}
      <PlaylistRow title="Playlists you follow" items={following.data} isLoading={following.isLoading} />
      <PlaylistRow title="Mixes from your library" items={shelf("library")} isLoading={available.isLoading} />
      <ArtistRow title="Artists you may like" description="Often played together with the artists you follow." items={similar.data?.artists} isLoading={similar.isLoading} />
      <AlbumRow title="New from your artists" items={followed.data?.recent} isLoading={followed.isLoading} />
      <AlbumRow title="Coming up" description="Announced by the artists you follow." items={followed.data?.upcoming} isLoading={followed.isLoading} />
      <PlaylistRow title="Made for you" description="From what you play and follow." items={shelf("for-you")} isLoading={available.isLoading} />
      <PopularTracks isEnabled={Boolean(lists?.enabled)} isLoading={popular.isLoading} />
      <AlbumRow title="Fresh releases" description="Released in the last two weeks, best-known artists first." items={lists?.freshReleases} isLoading={popular.isLoading} />
      <AlbumRow title="Popular albums" description="Most played this week on ListenBrainz." items={lists?.albums} isLoading={popular.isLoading} />
      <ArtistRow title="Popular artists" description="Most played this week on ListenBrainz." items={lists?.artists} isLoading={popular.isLoading} />
      <PlaylistRow title="Your playlists" description="From your accounts at the streaming services." items={shelf("own")} isLoading={available.isLoading} />
      <PlaylistRow title="Popular playlists" description="Picked by the streaming services." items={shelf("featured")} isLoading={available.isLoading} />
      {popularFailed && !isEmpty ? (
        <MessageBar intent="warning">
          <MessageBarBody>ListenBrainz could not be reached, so some lists are missing. Discogenius tries again later.</MessageBarBody>
        </MessageBar>
      ) : null}
      {silentServices.length ? (
        <MessageBar intent="warning">
          <MessageBarBody>{silentServices.join(" and ")} did not answer, so those playlists are missing.</MessageBarBody>
        </MessageBar>
      ) : null}
      {isEmpty && !isLoading && !followed.isError ? (
        <EmptyState
          title="Nothing new yet"
          description={popularFailed
            ? "Your artists have no new releases, and ListenBrainz could not be reached for what others play."
            : "Follow artists or connect a streaming service to see new music here."}
          icon={<MusicNote224Regular />}
          actions={popularFailed ? <Button onClick={() => { void popular.refetch(); void similar.refetch(); }}>Retry</Button> : undefined}
        />
      ) : null}
    </div>
  );
}
