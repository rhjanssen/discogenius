import { useState } from "react";
import { Button, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import {
  ArrowDownload24Filled,
  ArrowDownload24Regular,
  PersonAdd24Filled,
  PersonAdd24Regular,
  TextBulletListSquare24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { PlaylistDetailContract, PlaylistTrackContract, PlaylistTrackState } from "@contracts/playlists";
import { DataGrid, useDataGridCellStyles, type DataGridColumn } from "@/components/DataGrid";
import { ArtistCell } from "@/components/tracks/ArtistCell";
import { TrackCoverButton } from "@/components/tracks/TrackCoverButton";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { EmptyState } from "@/components/ui/ContentState";
import { useToast } from "@/hooks/useToast";
import { usePlayer } from "@/providers/PlayerContext";
import { api } from "@/services/api";
import { getAlbumPath } from "@/utils/albumNavigation";
import { dispatchActivityRefresh } from "@/utils/appEvents";
import { AUTOMATIC_ARTIST_LIBRARY_SCOPE } from "@/utils/artistMonitoring";
import { formatDurationSeconds } from "@/utils/format";
import { playlistQueue, playlistTrackId } from "@/utils/playlistQueue";

const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);
const PersonAdd24 = bundleIcon(PersonAdd24Filled, PersonAdd24Regular);

const useStyles = makeStyles({
  muted: { color: tokens.colorNeutralForeground2 },
  link: { color: "inherit", textDecorationLine: "none", ":hover": { textDecorationLine: "underline" } },
  mobileMeta: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
    "@media (min-width: 768px)": {
      display: "none",
    },
  },
  metaSeparator: { color: tokens.colorNeutralForeground4 },
});

const STATE_LABELS: Record<PlaylistTrackState, string> = {
  downloaded: "In your library",
  wanted: "Wanted",
  available: "Not monitored",
  unknown: "Artist not in your library",
};

type PlaylistTracksProps = {
  playlist: PlaylistDetailContract;
  /** Only show tracks whose library state is in this list; empty shows all. */
  statusFilter?: readonly PlaylistTrackState[];
  /** Only the first tracks; playing goes on through the whole list. */
  limit?: number;
  virtualized?: boolean;
};

/** The tracks of a playlist, with which of them you have and what you can do about the others. */
export function PlaylistTracks({ playlist, statusFilter, limit, virtualized }: PlaylistTracksProps) {
  const styles = useStyles();
  const dgCell = useDataGridCellStyles();
  const { toast } = useToast();
  const { playingTrackId, toggle } = usePlayer();
  /** Tracks asked for and artists added here; the library follows later. */
  const [requested, setRequested] = useState<ReadonlySet<string>>(new Set());
  const request = useMutation({
    mutationFn: ({ run }: { id: string; title: string; run: () => Promise<unknown> }) => run(),
    onSuccess: (_, { id, title }) => {
      setRequested((current) => new Set(current).add(id));
      toast({ title });
      dispatchActivityRefresh();
    },
    onError: (error) => toast({ title: "This could not be added", description: error.message, variant: "destructive" }),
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
                listedAs: { provider: playlist.provider, providerTrackId: track.providerTrackId },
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
              // The artist ids on our own lists are the catalogue's.
              run: () => playlist.provider === "discogenius"
                ? api.monitorArtist(track.providerArtistId, AUTOMATIC_ARTIST_LIBRARY_SCOPE, track.artistName)
                : api.importArtists({
                providerId: playlist.provider,
                category: playlist.category,
                listId: playlist.category === "favorite-tracks" ? undefined : playlist.listId,
                artistIds: [track.providerArtistId],
              }),
            })}
          />
        </AppTooltip>
      );
    }
    return null;
  };

  const artistName = (track: PlaylistTrackContract) =>
    track.artistMbid ? <Link className={styles.link} to={`/artist/${track.artistMbid}`}>{track.artistName}</Link> : track.artistName;

  const columns: DataGridColumn<PlaylistTrackContract>[] = [
    {
      key: "position", header: "#", width: "44px", align: "center", hideBelowWidth: 768,
      render: (track) => <Text size={200} className={styles.muted}>{track.position}</Text>,
    },
    {
      key: "cover", header: "", width: "52px", media: true,
      render: (track) => {
        const id = playlistTrackId(playlist, track);
        return <TrackCoverButton cover={track.cover} playing={playingTrackId === id} onPlay={() => toggle(id, playlistQueue(playlist))} />;
      },
    },
    {
      key: "title", header: "Title", width: "minmax(0, 3fr)", wrap: true,
      render: (track) => (
        <div className={dgCell.nameStack}>
          <span className={dgCell.nameCell}>{track.title}</span>
          <div className={styles.mobileMeta}>
            {artistName(track)}
            <span className={styles.metaSeparator}> · </span>
            {describe(track)}
          </div>
        </div>
      ),
    },
    {
      key: "artist", header: "Artist", width: "minmax(0, 2fr)", hideBelowWidth: 768,
      render: (track) => (
        <ArtistCell artistMbid={track.artistMbid ?? (playlist.provider === "discogenius" ? track.providerArtistId : null)} name={track.artistName}>
          <span className={dgCell.subtitleText}>{artistName(track)}</span>
        </ArtistCell>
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
      key: "state", header: "Status", width: "152px", hideBelowWidth: 768,
      render: (track) => <Text size={200} className={mergeClasses(track.state !== "downloaded" && styles.muted)}>{describe(track)}</Text>,
    },
    {
      key: "duration", header: "Time", width: "64px", align: "right", hideBelowWidth: 768,
      render: (track) => <Text size={200}>{track.duration ? formatDurationSeconds(track.duration) : null}</Text>,
    },
    { key: "action", header: "", width: "48px", align: "right", render: action },
  ];

  const hasFilter = Boolean(statusFilter && statusFilter.length > 0);
  const visibleTracks = hasFilter
    ? playlist.tracks.filter((track) => statusFilter!.includes(track.state))
    : playlist.tracks;

  return (
    <DataGrid
      ariaLabel={`Tracks of ${playlist.title}`}
      columns={columns}
      items={visibleTracks.slice(0, limit)}
      getRowKey={(track) => track.position}
      virtualized={virtualized}
      emptyContent={(
        <EmptyState
          title={hasFilter ? "No matching tracks" : "This playlist is empty"}
          icon={<TextBulletListSquare24Regular />}
        />
      )}
    />
  );
}
