import { useState } from "react";
import {
  Button,
  Menu,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarBody,
  Text,
  Title1,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import {
  ArrowDownload24Filled,
  ArrowDownload24Regular,
  ArrowSync24Regular,
  Add24Regular,
  Dismiss24Regular,
  PersonAdd24Filled,
  PersonAdd24Regular,
  TextBulletListSquare24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { PlaylistDownloadMode, PlaylistKey, PlaylistTrackContract, PlaylistTrackState } from "@contracts/playlists";
import { DataGrid, useDataGridCellStyles, type DataGridColumn } from "@/components/DataGrid";
import { DetailActions, useDetailActionButtonClass } from "@/components/media/DetailActions";
import { DetailArtwork, DetailHeader } from "@/components/media/DetailHeader";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { DataGridSkeleton } from "@/components/ui/LoadingSkeletons";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { useToast } from "@/hooks/useToast";
import { formatRelativeTime } from "@/pages/activity/activityUtils";
import { api } from "@/services/api";
import { getAlbumPath } from "@/utils/albumNavigation";
import { dispatchActivityRefresh } from "@/utils/appEvents";
import { formatDurationSeconds } from "@/utils/format";
import { providerArtworkThumbnailUrl } from "@/utils/providerArtworkThumbnail";

const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);
const PersonAdd24 = bundleIcon(PersonAdd24Filled, PersonAdd24Regular);

const useStyles = makeStyles({
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalL, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground2 },
  title: { overflowWrap: "anywhere", textAlign: "center", "@media (min-width: 768px)": { textAlign: "left" } },
  link: { color: "inherit", textDecorationLine: "none", ":hover": { textDecorationLine: "underline" } },
});

const STATE_LABELS: Record<PlaylistTrackState, string> = {
  downloaded: "In your library",
  wanted: "Wanted",
  available: "Not monitored",
  unknown: "Artist not in your library",
};

export default function PlaylistPage() {
  const styles = useStyles();
  const dgCell = useDataGridCellStyles();
  const detailActionButtonClass = useDetailActionButtonClass();
  const navigate = useNavigate();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const key = useParams() as unknown as PlaylistKey;
  const queryKey = ["playlists", key.provider, key.category, key.listId];
  const { data: playlist, isLoading, isError, error, refetch } = useQuery({ queryKey, queryFn: () => api.getPlaylist(key) });
  const showSkeleton = useDelayedVisible(isLoading);
  /** Tracks asked for and artists added on this page; the library follows later. */
  const [requested, setRequested] = useState<ReadonlySet<string>>(new Set());

  const failed = (title: string) => (reason: Error) => toast({ title, description: reason.message, variant: "destructive" });
  const follow = useMutation({
    mutationFn: (downloadMode?: PlaylistDownloadMode) => api.followPlaylist(key, downloadMode),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
      if (data.downloadMode !== "off") dispatchActivityRefresh();
      return queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
    onError: failed("The playlist could not be read"),
  });
  const unfollow = useMutation({
    mutationFn: () => api.unfollowPlaylist(key),
    onSuccess: async () => {
      toast({ title: `${playlist?.title} is no longer followed` });
      navigate("/playlists");
      await queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
    onError: failed("The playlist could not be removed"),
  });
  const request = useMutation({
    mutationFn: ({ run }: { id: string; title: string; run: () => Promise<unknown> }) => run(),
    onSuccess: (_, { id, title }) => {
      setRequested((current) => new Set(current).add(id));
      toast({ title });
      dispatchActivityRefresh();
    },
    onError: failed("This could not be added"),
  });

  const trackKey = (track: PlaylistTrackContract) => track.state === "unknown" ? `artist:${track.providerArtistId}` : `track:${track.trackMbid}`;
  const describe = (track: PlaylistTrackContract) => {
    if (requested.has(trackKey(track))) return track.state === "unknown" ? "Artist is being added" : "In the queue";
    return track.state === "unknown" && track.artistMbid ? "Not in the catalog" : STATE_LABELS[track.state];
  };

  const action = (track: PlaylistTrackContract) => {
    const id = trackKey(track);
    if (requested.has(id)) return null;
    const busy = request.isPending && request.variables.id === id;
    if (track.state === "available") {
      return (
        <AppTooltip content="Download" relationship="label">
          <Button
            appearance="subtle"
            icon={<ArrowDownload24 />}
            aria-label={`Download ${track.title}`}
            disabledFocusable={busy}
            onClick={() => request.mutate({
              id,
              title: `${track.title} added to the queue`,
              run: () => api.addToQueue(null, "track", null, {
                releaseGroupMbid: track.albumMbid,
                canonicalTrackMbid: track.trackMbid,
                listedAs: { provider: key.provider, providerTrackId: track.providerTrackId },
                title: track.title,
                artist: track.artistName,
              }),
            })}
          />
        </AppTooltip>
      );
    }
    if (track.state === "unknown" && track.providerArtistId && !track.artistMbid) {
      return (
        <AppTooltip content="Monitor artist" relationship="label">
          <Button
            appearance="subtle"
            icon={<PersonAdd24 />}
            aria-label={`Monitor ${track.artistName}`}
            disabledFocusable={busy}
            onClick={() => request.mutate({
              id,
              title: `${track.artistName} is being added`,
              run: () => api.importArtists({
                providerId: key.provider,
                category: key.category,
                listId: key.category === "favorite-tracks" ? undefined : key.listId,
                artistIds: [track.providerArtistId],
              }),
            })}
          />
        </AppTooltip>
      );
    }
    return null;
  };

  const columns: DataGridColumn<PlaylistTrackContract>[] = [
    {
      key: "position", header: "#", width: "40px", hideBelowWidth: 768,
      render: (track) => <Text size={200} className={styles.muted}>{track.position}</Text>,
    },
    {
      key: "title", header: "Title", width: "minmax(0, 3fr)", wrap: true,
      render: (track) => (
        <div className={dgCell.nameStack}>
          <span className={dgCell.nameCell}>{track.title}</span>
          <span className={dgCell.subtitleText}>
            {track.artistMbid ? <Link className={styles.link} to={`/artist/${track.artistMbid}`}>{track.artistName}</Link> : track.artistName}
          </span>
          <div className={dgCell.mobileMetaLine}><span className={dgCell.mobileMetaText}>{describe(track)}</span></div>
        </div>
      ),
    },
    {
      key: "album", header: "Album", width: "minmax(0, 2fr)", hideBelowWidth: 1024,
      render: (track) => (
        <Text size={200} truncate wrap={false} block>
          {track.albumMbid ? <Link className={styles.link} to={getAlbumPath(track.albumMbid)}>{track.albumTitle}</Link> : track.albumTitle}
        </Text>
      ),
    },
    {
      key: "state", header: "Status", width: "190px", hideBelowWidth: 768,
      render: (track) => <Text size={200} className={mergeClasses(track.state !== "downloaded" && styles.muted)}>{describe(track)}</Text>,
    },
    {
      key: "duration", header: "Time", width: "64px", align: "right", hideBelowWidth: 768,
      render: (track) => <Text size={200}>{formatDurationSeconds(track.duration)}</Text>,
    },
    { key: "action", header: "", width: "48px", align: "right", render: action },
  ];

  if (isError) {
    return (
      <ErrorState
        title="This playlist is unavailable"
        error={error}
        actions={<><Button onClick={() => void refetch()}>Retry</Button><Button onClick={() => navigate("/playlists")}>All playlists</Button></>}
      />
    );
  }
  if (!playlist) return showSkeleton ? <DataGridSkeleton /> : null;

  const autoDownload = (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button appearance="subtle" icon={<ArrowDownload24 />} disabledFocusable={follow.isPending} className={detailActionButtonClass}>
          {playlist.downloadMode === "off" ? "Auto-download off" : "Auto-download on"}
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList
          checkedValues={{ mode: [playlist.downloadMode] }}
          onCheckedValueChange={(_, { checkedItems }) => follow.mutate(checkedItems[0] as PlaylistDownloadMode)}
        >
          <MenuItemRadio name="mode" value="off">Do not download</MenuItemRadio>
          <MenuItemRadio name="mode" value="tracks">Download tracks of artists you have</MenuItemRadio>
          <MenuItemRadio name="mode" value="artists">Download tracks and monitor new artists</MenuItemRadio>
        </MenuList>
      </MenuPopover>
    </Menu>
  );

  const image = providerArtworkThumbnailUrl(playlist.provider, playlist.image, 640);
  const owned = playlist.tracks.filter(({ state }) => state === "downloaded").length;
  return (
    <div className={styles.page}>
      <DetailHeader artwork={<DetailArtwork image={image ? { src: image } : null} fallback={<TextBulletListSquare24Regular />} />}>
        <Text className={styles.muted}>{playlist.provider === "discogenius" ? "Made by Discogenius from the music you have" : `Playlist on ${playlist.providerName}`}</Text>
        <Title1 as="h1" className={styles.title}>{playlist.title}</Title1>
        <Text className={styles.muted}>
          {[
            `${owned} of ${playlist.tracks.length} tracks in your library`,
            playlist.syncedAt ? `Updated ${formatRelativeTime(playlist.syncedAt).toLowerCase()}` : null,
          ].filter(Boolean).join(" · ")}
        </Text>
        <DetailActions
          actions={playlist.followed ? [
            { key: "refresh", label: follow.isPending ? "Refreshing" : "Refresh", icon: <ArrowSync24Regular />, disabled: follow.isPending, onClick: () => follow.mutate(undefined) },
            ...(playlist.provider === "discogenius" ? [] : [
              { key: "auto-download", label: "Auto-download", control: autoDownload, onClick: () => follow.mutate(playlist.downloadMode === "off" ? "tracks" : "off") },
            ]),
            { key: "unfollow", label: "Unfollow", tooltip: "Keeps your music", icon: <Dismiss24Regular />, disabled: unfollow.isPending, onClick: () => unfollow.mutate() },
          ] : [
            { key: "follow", label: "Follow", icon: <Add24Regular />, primary: true, disabled: follow.isPending, onClick: () => follow.mutate(undefined) },
          ]}
        />
      </DetailHeader>
      {playlist.syncError ? (
        <MessageBar intent="warning">
          <MessageBarBody>The last refresh failed, so this can be an older list: {playlist.syncError}</MessageBarBody>
        </MessageBar>
      ) : null}
      <DataGrid
        ariaLabel={`Tracks of ${playlist.title}`}
        columns={columns}
        items={playlist.tracks}
        getRowKey={(track) => track.position}
        virtualized
        emptyContent={<EmptyState title="This playlist is empty" icon={<TextBulletListSquare24Regular />} />}
      />
    </div>
  );
}
