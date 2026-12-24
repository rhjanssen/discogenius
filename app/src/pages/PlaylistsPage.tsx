import { Button, MessageBar, MessageBarBody, Title2, makeStyles, tokens } from "@fluentui/react-components";
import { TextBulletListSquare24Regular } from "@fluentui/react-icons";
import { useQuery } from "@tanstack/react-query";
import type { PlaylistContract } from "@contracts/playlists";
import { MediaCard } from "@/components/cards/MediaCard";
import { useGridStyles } from "@/components/cards/cardStyles";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { CardGridSkeleton } from "@/components/ui/LoadingSkeletons";
import { PageHeader } from "@/components/ui/PageHeader";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useHorizontalScrollRestore } from "@/hooks/useHorizontalScrollRestore";
import { api } from "@/services/api";
import { getPlaylistPath } from "@/utils/playlistPath";
import { providerArtworkThumbnailUrl } from "@/utils/providerArtworkThumbnail";
import { formatSourceProviderLabel } from "@/utils/sourceProvider";

const useStyles = makeStyles({
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalXXL, minWidth: 0 },
  section: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalM, minWidth: 0 },
});

type ShelfProps = { title: string; playlists: PlaylistContract[]; showService?: boolean };

function Shelf({ title, playlists, showService = false }: ShelfProps) {
  const styles = useStyles();
  const gridStyles = useGridStyles();
  const scrollRef = useHorizontalScrollRestore(`playlists:${title}`);
  if (!playlists.length) return null;
  return (
    <section className={styles.section} aria-label={title}>
      <Title2 as="h2">{title}</Title2>
      <div ref={scrollRef} className={gridStyles.carousel}>
        {playlists.map((playlist) => (
          <MediaCard
            key={getPlaylistPath(playlist)}
            to={getPlaylistPath(playlist)}
            imageUrl={providerArtworkThumbnailUrl(playlist.provider, playlist.image, 320) ?? null}
            placeholder={<TextBulletListSquare24Regular />}
            alt={playlist.title}
            title={playlist.title}
            subtitle={[
              showService ? formatSourceProviderLabel(playlist.provider) : null,
              playlist.trackCount === null ? null : `${playlist.trackCount} ${playlist.trackCount === 1 ? "track" : "tracks"}`,
            ].filter(Boolean).join(" · ") || undefined}
          />
        ))}
      </div>
    </section>
  );
}

export default function PlaylistsPage() {
  const styles = useStyles();
  const followed = useQuery({ queryKey: ["playlists", "followed"], queryFn: () => api.getFollowedPlaylists() });
  const available = useQuery({ queryKey: ["playlists", "available"], queryFn: () => api.getAvailablePlaylists() });
  const isLoading = followed.isLoading || available.isLoading;
  const showSkeleton = useDelayedVisible(isLoading);
  const shelves = available.data?.shelves ?? [];
  const unavailable = available.data?.unavailable ?? [];

  return (
    <div className={styles.page}>
      <PageHeader title="Playlists" description="Follow a playlist to see which tracks you have and to play them in your media server." />
      {followed.isError ? (
        <ErrorState title="Your playlists are unavailable" error={followed.error} actions={<Button onClick={() => void followed.refetch()}>Retry</Button>} />
      ) : null}
      <Shelf title="Following" playlists={followed.data ?? []} showService />
      {shelves.map((shelf) => <Shelf key={`${shelf.provider}:${shelf.title}`} title={shelf.title} playlists={shelf.playlists} />)}
      {isLoading && showSkeleton ? <CardGridSkeleton cards={6} /> : null}
      {available.isError ? (
        <ErrorState title="The playlists of your services are unavailable" error={available.error} actions={<Button onClick={() => void available.refetch()}>Retry</Button>} />
      ) : null}
      {unavailable.length ? (
        <MessageBar intent="warning">
          <MessageBarBody>{unavailable.join(" and ")} did not answer, so those playlists are missing.</MessageBarBody>
        </MessageBar>
      ) : null}
      {available.data && !shelves.length && !unavailable.length && !followed.data?.length ? (
        <EmptyState
          title="No playlists yet"
          description="Connect a streaming service in Settings to see its playlists here."
          icon={<TextBulletListSquare24Regular />}
        />
      ) : null}
    </div>
  );
}
