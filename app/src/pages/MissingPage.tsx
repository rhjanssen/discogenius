import { useRef, useState } from "react";
import { Button, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { ArrowDownload24Filled, ArrowDownload24Regular, CheckmarkCircle24Regular, MusicNote224Regular, bundleIcon } from "@fluentui/react-icons";
import { useNavigate } from "react-router-dom";
import type { MissingEditionContract } from "@contracts/wanted";
import { DataGrid, useDataGridCellStyles, type DataGridColumn } from "@/components/DataGrid";
import { NoServiceNotice } from "@/components/NoServiceNotice";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { CoverThumb } from "@/components/ui/CoverThumb";
import { DataGridSkeleton } from "@/components/ui/LoadingSkeletons";
import { PageHeader } from "@/components/ui/PageHeader";
import FilterMenu from "@/components/FilterMenu";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { ignoreProgressTickEvents, useInfiniteFeed } from "@/hooks/useInfiniteFeed";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useNoServiceConnected } from "@/hooks/useNoServiceConnected";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { navigateToAlbum } from "@/utils/albumNavigation";
import { dispatchActivityRefresh } from "@/utils/appEvents";
import { mediaCoverProxySrc } from "@/utils/artwork";
import { formatSourceProviderLabel } from "@/utils/sourceProvider";

const ArrowDownload24 = bundleIcon(ArrowDownload24Filled, ArrowDownload24Regular);

const useStyles = makeStyles({
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalL, minWidth: 0 },
  reason: { overflowWrap: "anywhere" },
  error: { color: tokens.colorStatusDangerForeground1 },
  muted: { color: tokens.colorNeutralForeground2 },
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
  desktopSubtitle: {
    display: "none",
    "@media (min-width: 768px)": {
      display: "block",
    },
  },
});

const tracks = (count: number) => `${count} ${count === 1 ? "track" : "tracks"}`;

function describeReason(item: MissingEditionContract, noService: boolean): string {
  const provider = formatSourceProviderLabel(item.provider);
  switch (item.reason) {
    case "downloading": return "Downloading";
    case "queued": return "In the queue";
    case "failed": return `Download failed: ${item.error}`;
    case "unavailable": return noService ? "No streaming service connected" : "Not available from a connected service";
    case "available":
      return item.availableTracks < item.missingTracks
        ? `${provider} has ${item.availableTracks} of these ${tracks(item.missingTracks)}`
        : `Available on ${provider}`;
  }
}

export default function MissingPage() {
  const styles = useStyles();
  const dgCell = useDataGridCellStyles();
  const navigate = useNavigate();
  const { toast } = useToast();
  const noService = useNoServiceConnected();
  const [busy, setBusy] = useState<ReadonlySet<number | "all">>(new Set());
  const [confirmDownloadAllOpen, setConfirmDownloadAllOpen] = useState(false);
  const [includeQueued, setIncludeQueued] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const feed = useInfiniteFeed<MissingEditionContract>({
    queryKey: ["missingEditions", includeQueued],
    pageSize: 50,
    refreshErrorFallbackMessage: "The missing albums could not be loaded.",
    fetchPage: async ({ limit, offset, timeoutMs }) => {
      let page = await api.getMissingEditions({ limit, offset, includeQueued, timeoutMs });
      // A page without results can still be followed by one with results.
      while (page.items.length === 0 && page.hasMore) {
        page = await api.getMissingEditions({ limit, offset: page.nextOffset, includeQueued, timeoutMs });
      }
      return { ...page, offset };
    },
    getItemId: (item) => item.id,
    // An import reports every file, and then itself.
    globalEventFilter: (event) => event.type !== "file.added" && ignoreProgressTickEvents(event),
  });
  useInfiniteScroll({
    sentinelRef,
    hasMore: Boolean(feed.hasNextPage),
    isLoading: feed.isFetchingNextPage,
    onLoadMore: async () => { await feed.fetchNextPage(); },
  });
  // After a filter change the feed still holds the albums of the other filter.
  const isLoading = feed.isInitialLoading || feed.isPlaceholderData;
  const showSkeleton = useDelayedVisible(isLoading);

  const start = async (key: number | "all", title: string, run: () => Promise<unknown>) => {
    setBusy((current) => new Set(current).add(key));
    try {
      await run();
      toast({ title });
      dispatchActivityRefresh();
    } catch (error) {
      toast({
        title: "Download could not start",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setBusy((current) => new Set([...current].filter((item) => item !== key)));
    }
  };

  const columns: DataGridColumn<MissingEditionContract>[] = [
    {
      key: "cover",
      header: "",
      width: "48px",
      media: true,
      render: (item) => (
        <CoverThumb
          src={mediaCoverProxySrc({ cover: item.cover })}
          className={dgCell.thumbnailSquare}
          fallback={<div className={mergeClasses(dgCell.thumbnailSquare, dgCell.thumbnailPlaceholder)}><MusicNote224Regular /></div>}
        />
      ),
    },
    {
      key: "album",
      header: "Album",
      width: "minmax(0, 3fr)",
      wrap: true,
      render: (item) => (
        <div className={dgCell.nameStack}>
          <span className={dgCell.nameCell}>{item.editionTitle ?? item.title}</span>
          <span className={mergeClasses(dgCell.subtitleText, styles.desktopSubtitle)}>{item.artistName}</span>
          <div className={styles.mobileMeta}>
            {item.artistName}
            <span className={styles.metaSeparator}> · </span>
            <span className={item.reason === "failed" ? styles.error : undefined}>
              {item.slot === "spatial" ? `${item.libraryName} · ` : ""}{describeReason(item, noService)}
            </span>
          </div>
        </div>
      ),
    },
    {
      key: "library",
      header: "Library",
      width: "100px",
      hideBelowWidth: 768,
      render: (item) => <Text size={200}>{item.libraryName}</Text>,
    },
    {
      key: "released",
      header: "Released",
      width: "100px",
      hideBelowWidth: 1024,
      render: (item) => <Text size={200}>{item.releaseDate ?? "Unknown"}</Text>,
    },
    {
      key: "missing",
      header: "Missing",
      width: "110px",
      hideBelowWidth: 768,
      render: (item) => (
        <Text size={200}>
          {item.missingTracks === item.totalTracks ? tracks(item.totalTracks) : `${item.missingTracks} of ${tracks(item.totalTracks)}`}
        </Text>
      ),
    },
    {
      key: "reason",
      header: "Why",
      width: "minmax(0, 2fr)",
      wrap: true,
      hideBelowWidth: 768,
      render: (item) => (
        <Text size={200} className={mergeClasses(styles.reason, item.reason === "failed" ? styles.error : styles.muted)}>
          {describeReason(item, noService)}
        </Text>
      ),
    },
    {
      key: "action",
      header: "",
      width: "48px",
      align: "right",
      render: (item) => (item.reason === "available" || item.reason === "failed") ? (
        <AppTooltip content={item.reason === "failed" ? "Try again" : "Download"} relationship="label">
          <Button
            appearance="subtle"
            icon={<ArrowDownload24 />}
            aria-label={`${item.reason === "failed" ? "Try again" : "Download"}: ${item.title}`}
            disabledFocusable={busy.has(item.id)}
            onClick={() => void start(item.id, `${item.title} added to the queue`, () => api.downloadMissingEdition(item.id))}
          />
        </AppTooltip>
      ) : null,
    },
  ];

  return (
    <div className={styles.page}>
      <PageHeader
        title="Missing"
        description="Monitored albums that are out but not complete, and why."
        actions={(
          <>
            <FilterMenu
              groups={[{
                name: "queued",
                label: "Also show",
                options: [{ value: "queued", label: "Albums in the queue" }],
                checked: includeQueued ? ["queued"] : [],
                onChange: (checked) => setIncludeQueued(checked.includes("queued")),
              }]}
            />
            <Button
              appearance="primary"
              icon={<ArrowDownload24 />}
              disabledFocusable={busy.has("all") || noService || feed.items.length === 0}
              onClick={() => setConfirmDownloadAllOpen(true)}
            >
              Download all
            </Button>
          </>
        )}
      />
      <NoServiceNotice />
      {isLoading ? (
        showSkeleton ? <DataGridSkeleton /> : null
      ) : feed.hasRefreshError && feed.items.length === 0 ? (
        <ErrorState
          title="Missing albums unavailable"
          description={feed.refreshErrorMessage ?? undefined}
          actions={<Button onClick={() => void feed.refetch()}>Retry</Button>}
        />
      ) : (
        <DataGrid
          ariaLabel="Missing albums"
          columns={columns}
          items={feed.items}
          getRowKey={(item) => item.id}
          onRowClick={(item) => navigateToAlbum(navigate, item.albumId)}
          virtualized
          emptyContent={(
            <EmptyState
              title={includeQueued ? "Nothing is missing" : "Nothing needs your attention"}
              description={includeQueued
                ? "Every monitored album that is out is complete."
                : "Every monitored album that is out is complete, or in the queue."}
              icon={<CheckmarkCircle24Regular />}
            />
          )}
        />
      )}
      <div ref={sentinelRef} aria-hidden="true" />
      <ConfirmDialog
        open={confirmDownloadAllOpen}
        busy={busy.has("all")}
        title="Download all missing albums?"
        confirm={{ children: "Download all" }}
        onCancel={() => setConfirmDownloadAllOpen(false)}
        onConfirm={() => {
          void start("all", "Everything available is being queued", () => api.runSystemTask("download-missing"))
            .then(() => setConfirmDownloadAllOpen(false));
        }}
      >
        This queues a download for every available monitored album that is not yet complete.
      </ConfirmDialog>
    </div>
  );
}
