import type { ReactNode } from "react";
import { Button, MessageBar, MessageBarBody, Text, Title2, makeStyles, tokens } from "@fluentui/react-components";
import { MusicNote224Regular, PersonAdd24Filled, PersonAdd24Regular, bundleIcon } from "@fluentui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { DiscoverAlbumContract, DiscoverArtistContract } from "@contracts/discover";
import { MediaCard } from "@/components/cards/MediaCard";
import { useGridStyles } from "@/components/cards/cardStyles";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { CardGridSkeleton } from "@/components/ui/LoadingSkeletons";
import { PageHeader } from "@/components/ui/PageHeader";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useHorizontalScrollRestore } from "@/hooks/useHorizontalScrollRestore";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { getAlbumPath } from "@/utils/albumNavigation";
import { dispatchActivityRefresh, dispatchLibraryUpdated } from "@/utils/appEvents";
import { AUTOMATIC_ARTIST_LIBRARY_SCOPE } from "@/utils/artistMonitoring";

const PersonAdd24 = bundleIcon(PersonAdd24Filled, PersonAdd24Regular);
const DISCOVER_KEY = "discover";
/** Downloads are found through an artist, and this is not one. */
const VARIOUS_ARTISTS = "89ad4ac3-39f7-470e-963a-56509c546377";

const useStyles = makeStyles({
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalXXL, minWidth: 0 },
  section: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalM, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground2 },
  artists: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
    columnGap: tokens.spacingHorizontalXXL,
    rowGap: tokens.spacingVerticalXS,
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  artist: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalM,
    minWidth: 0,
    minHeight: "40px",
  },
  rank: { color: tokens.colorNeutralForeground3, width: "24px", textAlign: "right", flexShrink: 0 },
  artistName: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: tokens.colorNeutralForeground1,
    textDecorationLine: "none",
    ":hover": { textDecorationLine: "underline" },
  },
});

/** Refreshes the page's own marks and the rest of the app after a change. */
function useLibraryChange<Item extends { mbid: string }>(change: (item: Item) => Promise<unknown>, title: (item: Item) => string) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: change,
    onSuccess: (_, item) => {
      toast({ title: title(item) });
      dispatchLibraryUpdated();
      dispatchActivityRefresh();
      return queryClient.invalidateQueries({ queryKey: [DISCOVER_KEY] });
    },
    onError: (error) => toast({ title: "Could not change this", description: error.message, variant: "destructive" }),
  });
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <section className={styles.section} aria-label={title}>
      <div>
        <Title2 as="h2" block>{title}</Title2>
        {description ? <Text className={styles.muted}>{description}</Text> : null}
      </div>
      {children}
    </section>
  );
}

type AlbumRowProps = {
  title: string;
  description?: string;
  albums: DiscoverAlbumContract[] | null | undefined;
};

function AlbumRow({ title, description, albums }: AlbumRowProps) {
  const gridStyles = useGridStyles();
  const scrollRef = useHorizontalScrollRestore(`discover:${title}`);
  const monitor = useLibraryChange<DiscoverAlbumContract>(
    (album) => api.monitorAlbum(album.mbid, { allLibraries: true }, !album.monitored),
    (album) => `${album.title} is ${album.monitored ? "no longer" : "now"} monitored`,
  );
  if (!albums?.length) return null;
  return (
    <Section title={title} description={description}>
      <div ref={scrollRef} className={gridStyles.carousel}>
        {albums.map((album) => (
          <MediaCard
            key={album.mbid}
            to={getAlbumPath(album.mbid)}
            imageUrl={album.cover}
            alt={album.title}
            title={album.title}
            subtitle={[album.artistName, album.releaseDate].filter(Boolean).join(" · ")}
            placeholder={<MusicNote224Regular />}
            monitored={album.monitored}
            onMonitorToggle={album.artistMbid === VARIOUS_ARTISTS && !album.monitored ? undefined : () => monitor.mutate(album)}
          />
        ))}
      </div>
    </Section>
  );
}

function PopularArtists({ artists }: { artists: DiscoverArtistContract[] | null }) {
  const styles = useStyles();
  const follow = useLibraryChange<DiscoverArtistContract>(
    (artist) => api.monitorArtist(artist.mbid, AUTOMATIC_ARTIST_LIBRARY_SCOPE, artist.name),
    (artist) => `${artist.name} is now monitored`,
  );
  if (!artists?.length) return null;
  return (
    <Section title="Popular artists" description="Most played this week on ListenBrainz.">
      <ol className={styles.artists}>
        {artists.map((artist, index) => (
          <li key={artist.mbid} className={styles.artist}>
            <Text className={styles.rank}>{index + 1}</Text>
            <Link to={`/artist/${artist.mbid}`} className={styles.artistName}>{artist.name}</Link>
            {artist.followed ? <Text size={200} className={styles.muted}>In your library</Text> : (
              <Button
                size="small"
                appearance="subtle"
                icon={<PersonAdd24 />}
                aria-label={`Monitor ${artist.name}`}
                disabledFocusable={follow.isPending && follow.variables.mbid === artist.mbid}
                onClick={() => follow.mutate(artist)}
              />
            )}
          </li>
        ))}
      </ol>
    </Section>
  );
}

export default function DiscoverPage() {
  const styles = useStyles();
  const followed = useQuery({ queryKey: [DISCOVER_KEY, "followed"], queryFn: () => api.getFollowedReleases() });
  // The server keeps these lists; asking again picks up the switch in Settings at once.
  const popular = useQuery({ queryKey: [DISCOVER_KEY, "popular"], queryFn: () => api.getPopularMusic(), staleTime: 0 });
  const showSkeleton = useDelayedVisible(followed.isLoading || popular.isLoading);

  const lists = popular.data;
  const popularFailed = popular.isError
    || (lists?.enabled && (lists.freshReleases === null || lists.albums === null || lists.artists === null));
  const isEmpty = [followed.data?.upcoming, followed.data?.recent, lists?.freshReleases, lists?.albums, lists?.artists]
    .every((list) => !list?.length);
  const isLoading = followed.isLoading || popular.isLoading;

  return (
    <div className={styles.page}>
      <PageHeader title="Discover" description="New music from the artists you follow, and what others play." />
      {followed.isError ? (
        <ErrorState title="New releases unavailable" error={followed.error} actions={<Button onClick={() => void followed.refetch()}>Retry</Button>} />
      ) : null}
      <AlbumRow title="New from your artists" albums={followed.data?.recent} />
      <AlbumRow title="Coming up" description="Announced by the artists you follow." albums={followed.data?.upcoming} />
      <AlbumRow title="Fresh releases" description="Released in the last two weeks, most played first." albums={lists?.freshReleases} />
      <AlbumRow title="Popular albums" description="Most played this week on ListenBrainz." albums={lists?.albums} />
      {lists ? <PopularArtists artists={lists.artists} /> : null}
      {isLoading && showSkeleton ? <CardGridSkeleton cards={6} /> : null}
      {popularFailed ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            {isEmpty ? "ListenBrainz could not be reached." : "ListenBrainz could not be reached, so some lists are missing."} Discogenius tries again later.
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {isEmpty && !isLoading && !followed.isError && !popularFailed ? (
        <EmptyState title="Nothing new yet" description="Follow artists to see their new releases here." icon={<MusicNote224Regular />} />
      ) : null}
    </div>
  );
}
