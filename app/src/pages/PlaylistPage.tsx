import { useEffect, useState } from "react";
import {
  Button,
  Menu,
  MenuGroup,
  MenuGroupHeader,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarBody,
  Text,
  Title1,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import {
  ArrowDownload24Filled,
  ArrowDownload24Regular,
  ArrowSync24Regular,
  Add24Regular,
  Dismiss24Regular,
  Heart24Regular,
  Play24Filled,
  Stop24Filled,
  TextBulletListSquare24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";
import type { PlaylistDownloadMode, PlaylistKey, PlaylistTrackState } from "@contracts/playlists";
import FilterMenu from "@/components/FilterMenu";
import { PlaylistCoverCollage } from "@/components/PlaylistArtwork";
import { PlaylistTracks } from "@/components/PlaylistTracks";
import { derivePlaylistCovers } from "@/utils/playlistCovers";
import { DetailActions } from "@/components/media/DetailActions";
import { useDetailActionButtonClass } from "@/components/media/detailStyles";
import { DetailArtwork, DetailHeader } from "@/components/media/DetailHeader";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ErrorState } from "@/components/ui/ContentState";
import { PageLoading } from "@/components/loading/PageLoading";
import { useArtworkAmbience } from "@/hooks/useArtworkAmbience";
import { useToast } from "@/hooks/useToast";
import { useUltraBlurHero } from "@/hooks/useUltraBlurHero";
import { formatRelativeTime } from "@/pages/activity/activityUtils";
import { api } from "@/services/api";
import { dispatchActivityRefresh } from "@/utils/appEvents";
import { usePlayer } from "@/providers/PlayerContext";
import { playlistQueue } from "@/utils/playlistQueue";
import { providerArtworkThumbnailUrl } from "@/utils/providerArtworkThumbnail";

const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);

const DOWNLOAD_MODES: ReadonlyArray<{ mode: PlaylistDownloadMode; short: string; label: string; explained: string }> = [
  { mode: "off", short: "Nothing", label: "Nothing", explained: "Only keep the list up to date" },
  { mode: "tracks", short: "Tracks", label: "Tracks on the playlist", explained: "Artists and albums stay unmonitored" },
  { mode: "albums", short: "Albums", label: "Albums these tracks are on", explained: "Monitors each album, not the artist" },
  { mode: "artists", short: "Artists", label: "Everything by these artists", explained: "Monitors each artist you do not have" },
];

const STATUS_FILTER_OPTIONS: ReadonlyArray<{ value: PlaylistTrackState; label: string }> = [
  { value: "downloaded", label: "In your library" },
  { value: "wanted", label: "Wanted" },
  { value: "available", label: "Not monitored" },
  { value: "unknown", label: "Not in library" },
];

const useStyles = makeStyles({
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalL, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground2 },
  title: { overflowWrap: "anywhere", textAlign: "center", "@media (min-width: 768px)": { textAlign: "left" } },
  toolbar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: tokens.spacingHorizontalM },
});

export default function PlaylistPage() {
  const styles = useStyles();
  const detailActionButtonClass = useDetailActionButtonClass();
  const navigate = useNavigate();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const key = useParams() as unknown as PlaylistKey;
  const [statusFilter, setStatusFilter] = useState<PlaylistTrackState[]>([]);
  const [confirmUnfollowOpen, setConfirmUnfollowOpen] = useState(false);
  useEffect(() => {
    setStatusFilter([]);
    setConfirmUnfollowOpen(false);
  }, [key.provider, key.category, key.listId]);
  const queryKey = ["playlists", key.provider, key.category, key.listId];
  const { data: playlist, isError, error, refetch } = useQuery({ queryKey, queryFn: () => api.getPlaylist(key) });
  const { playingTrackId, toggle } = usePlayer();
  const explicitImage = providerArtworkThumbnailUrl(key.provider, playlist?.image, 640) ?? null;
  const fallbackCovers = explicitImage ? [] : derivePlaylistCovers(playlist?.tracks);
  const useCollage = !explicitImage && fallbackCovers.length >= 4;
  const primaryImage = explicitImage ?? fallbackCovers[0] ?? null;
  useArtworkAmbience(playlist && primaryImage);
  const { heroProps } = useUltraBlurHero(useCollage ? null : primaryImage);
  const failed = (title: string) => (reason: Error) => toast({ title, description: reason.message, variant: "destructive" });
  const follow = useMutation({
    mutationFn: (downloadMode?: PlaylistDownloadMode) => api.followPlaylist(key, downloadMode),
    onMutate: () => ({ wasFollowed: Boolean(playlist?.followed) }),
    onSuccess: (data, _downloadMode, context) => {
      queryClient.setQueryData(queryKey, data);
      dispatchActivityRefresh();
      toast({
        title: context?.wasFollowed ? `${data.title} refreshed` : `Following ${data.title}`,
        variant: "info",
      });
      return queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
    onError: failed("The playlist could not be read"),
  });
  const unfollow = useMutation({
    mutationFn: () => api.unfollowPlaylist(key),
    onSuccess: async () => {
      setConfirmUnfollowOpen(false);
      toast({ title: `${playlist?.title} is no longer followed` });
      navigate("/discover");
      await queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
    onError: (reason: Error) => {
      setConfirmUnfollowOpen(false);
      failed("The playlist could not be removed")(reason);
    },
  });
  if (isError) {
    return (
      <ErrorState
        title="This playlist is unavailable"
        error={error}
        actions={<><Button onClick={() => void refetch()}>Retry</Button><Button onClick={() => navigate("/discover")}>Discover</Button></>}
      />
    );
  }
  if (!playlist) return <PageLoading />;

  const downloads = (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          icon={playlist.followed ? <ArrowDownload24 /> : <Add24Regular />}
          disabledFocusable={follow.isPending}
          className={detailActionButtonClass}
        >
          {playlist.followed ? `Downloads: ${DOWNLOAD_MODES.find(({ mode }) => mode === playlist.downloadMode)?.short.toLowerCase()}` : "Follow"}
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList
          checkedValues={{ mode: playlist.followed ? [playlist.downloadMode] : [] }}
          onCheckedValueChange={(_, { checkedItems }) => follow.mutate(checkedItems[0] as PlaylistDownloadMode)}
        >
          <MenuGroup>
            <MenuGroupHeader>What to download</MenuGroupHeader>
            {DOWNLOAD_MODES.map(({ mode, label, explained }) => (
              <MenuItemRadio key={mode} name="mode" value={mode} subText={explained}>{label}</MenuItemRadio>
            ))}
          </MenuGroup>
        </MenuList>
      </MenuPopover>
    </Menu>
  );

  const queue = playlistQueue(playlist);
  const playing = queue.find(({ id }) => id === playingTrackId);
  const owned = playlist.tracks.filter(({ state }) => state === "downloaded").length;
  const visibleCount = statusFilter.length > 0
    ? playlist.tracks.filter(({ state }) => statusFilter.includes(state)).length
    : playlist.tracks.length;
  const defaultIcon = playlist.category === "favorite-tracks" ? <Heart24Regular /> : <TextBulletListSquare24Regular />;
  return (
    <div className={styles.page}>
      <DetailHeader
        artwork={
          <DetailArtwork
            image={!useCollage && primaryImage ? { src: primaryImage, ...heroProps } : null}
            fallback={useCollage ? <PlaylistCoverCollage covers={fallbackCovers} fallback={defaultIcon} /> : defaultIcon}
          />
        }
      >
        <Text className={styles.muted}>{playlist.provider === "discogenius" ? "Made by Discogenius" : `Playlist on ${playlist.providerName}`}</Text>
        <Title1 as="h1" className={styles.title}>{playlist.title}</Title1>
        <Text className={styles.muted}>
          {[
            `${owned} of ${playlist.tracks.length} tracks in your library`,
            playlist.syncedAt ? `Updated ${formatRelativeTime(playlist.syncedAt).toLowerCase()}` : null,
          ].filter(Boolean).join(" · ")}
        </Text>
        <DetailActions
          actions={[
            ...(queue.length ? [{
              key: "play",
              label: playing ? "Stop" : "Play",
              icon: playing ? <Stop24Filled /> : <Play24Filled />,
              primary: !playing,
              onClick: () => toggle((playing ?? queue[0]).id, queue),
            }] : []),
            ...(playlist.provider === "discogenius" ? [] : [{ key: "downloads", label: playlist.followed ? "Downloads" : "Follow", control: downloads, onClick: () => follow.mutate(undefined) }]),
            ...(playlist.followed ? [
            { key: "refresh", label: follow.isPending ? "Refreshing" : "Refresh", icon: <ArrowSync24Regular />, disabled: follow.isPending, onClick: () => follow.mutate(undefined) },
            { key: "unfollow", label: "Unfollow", tooltip: "Keeps your music", icon: <Dismiss24Regular />, disabled: unfollow.isPending, onClick: () => setConfirmUnfollowOpen(true) },
            ] : playlist.provider !== "discogenius" ? [] : [
              { key: "follow", label: "Follow", icon: <Add24Regular />, disabled: follow.isPending, onClick: () => follow.mutate(undefined) },
            ]),
          ]}
        />
      </DetailHeader>
      {playlist.syncError ? (
        <MessageBar intent="warning">
          <MessageBarBody>The last refresh failed, so this can be an older list: {playlist.syncError}</MessageBarBody>
        </MessageBar>
      ) : null}
      {playlist.tracks.length > 0 || statusFilter.length > 0 ? (
        <div className={styles.toolbar}>
          <Text size={200} className={styles.muted}>
            {statusFilter.length > 0
              ? `Showing ${visibleCount} of ${playlist.tracks.length} ${playlist.tracks.length === 1 ? "track" : "tracks"}`
              : `${playlist.tracks.length} ${playlist.tracks.length === 1 ? "track" : "tracks"}`}
          </Text>
          <FilterMenu
            groups={[{
              name: "status",
              label: "Status",
              options: STATUS_FILTER_OPTIONS,
              checked: statusFilter,
              onChange: (checked) => setStatusFilter(checked as PlaylistTrackState[]),
            }]}
          />
        </div>
      ) : null}
      <PlaylistTracks playlist={playlist} statusFilter={statusFilter} virtualized />
      <ConfirmDialog
        open={confirmUnfollowOpen}
        busy={unfollow.isPending}
        title={`Unfollow ${playlist.title}?`}
        confirm={{ children: "Unfollow" }}
        onCancel={() => setConfirmUnfollowOpen(false)}
        onConfirm={() => unfollow.mutate()}
      >
        Discogenius will stop refreshing this playlist and remove it from synced media servers. Downloaded music stays in your library.
      </ConfirmDialog>
    </div>
  );
}
