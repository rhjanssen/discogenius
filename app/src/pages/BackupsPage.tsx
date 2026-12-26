import { useState } from "react";
import {
  Button,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Text,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import {
  ArrowCounterclockwise24Filled,
  ArrowCounterclockwise24Regular,
  Delete24Filled,
  Delete24Regular,
  DocumentDatabase24Regular,
  Save24Filled,
  Save24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BackupContract } from "@contracts/backups";
import { DataGrid, type DataGridColumn } from "@/components/DataGrid";
import { BackupRetentionSettings } from "@/components/settings/BackupRetentionSettings";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";
import { DataGridSkeleton } from "@/components/ui/LoadingSkeletons";
import { PageHeader } from "@/components/ui/PageHeader";
import { useDebouncedQueryInvalidation } from "@/hooks/useDebouncedQueryInvalidation";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";
import { ignoreProgressTickEvents } from "@/hooks/useInfiniteFeed";
import { useToast } from "@/hooks/useToast";
import { api } from "@/services/api";
import { formatFileSize } from "@/utils/format";

const ArrowCounterclockwise24 = bundleIcon(ArrowCounterclockwise24Filled, ArrowCounterclockwise24Regular);
const Delete24 = bundleIcon(Delete24Filled, Delete24Regular);
const Save24 = bundleIcon(Save24Filled, Save24Regular);

const QUERY_KEY = ["backups"];

const useStyles = makeStyles({
  page: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalL, minWidth: 0 },
  note: { color: tokens.colorNeutralForeground2, overflowWrap: "anywhere" },
});

const formatTime = (time: string) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function BackupsPage() {
  const styles = useStyles();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState<{ action: "restore" | "delete"; backup: BackupContract } | null>(null);
  const [busy, setBusy] = useState(false);
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: QUERY_KEY, queryFn: () => api.getBackups() });
  const showSkeleton = useDelayedVisible(isLoading);
  useDebouncedQueryInvalidation({
    queryKeys: [QUERY_KEY],
    globalEvents: ["command.added", "command.updated"],
    globalEventFilter: ignoreProgressTickEvents,
  });

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast({
        title: "That did not work",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    }
    await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    setBusy(false);
    setQuestion(null);
  };

  const restore = data?.restore;
  const restoreTime = data?.backups.find((backup) => backup.name === restore?.name)?.time;
  const restoreName = restoreTime ? `the backup of ${formatTime(restoreTime)}` : restore?.name;

  const columns: DataGridColumn<BackupContract>[] = [
    { key: "time", header: "Made", width: "minmax(0, 1fr)", render: (backup) => <Text>{formatTime(backup.time)}</Text> },
    { key: "size", header: "Size", width: "110px", render: (backup) => <Text size={200}>{formatFileSize(backup.size)}</Text> },
    {
      key: "actions",
      header: "",
      width: "88px",
      align: "right",
      render: (backup) => (
        <>
          <AppTooltip content="Restore" relationship="label">
            <Button
              appearance="subtle"
              icon={<ArrowCounterclockwise24 />}
              aria-label={`Restore the backup of ${formatTime(backup.time)}`}
              onClick={() => setQuestion({ action: "restore", backup })}
            />
          </AppTooltip>
          <AppTooltip content="Delete" relationship="label">
            <Button
              appearance="subtle"
              icon={<Delete24 />}
              aria-label={`Delete the backup of ${formatTime(backup.time)}`}
              onClick={() => setQuestion({ action: "delete", backup })}
            />
          </AppTooltip>
        </>
      ),
    },
  ];

  return (
    <div className={styles.page}>
      <PageHeader
        title="Backups"
        description="Your library, choices, history and settings. The music itself is not in a backup."
        actions={(
          <Button
            appearance="primary"
            icon={<Save24 />}
            disabledFocusable={!data || data.running || busy}
            onClick={() => void run(api.createBackup.bind(api))}
          >
            {data?.running ? "Backing up" : "Back up now"}
          </Button>
        )}
      />
      {restore ? (
        <MessageBar intent={restore.error ? "error" : "warning"} layout="multiline">
          <MessageBarBody>
            {restore.error
              ? `Discogenius could not restore ${restoreName}: ${restore.error}. Nothing was changed.`
              : `Restart Discogenius to restore ${restoreName}. Until then everything stays as it is.`}
          </MessageBarBody>
          <MessageBarActions>
            <Button disabled={busy} onClick={() => void run(api.cancelRestore.bind(api))}>
              {restore.error ? "Dismiss" : "Cancel restore"}
            </Button>
          </MessageBarActions>
        </MessageBar>
      ) : null}
      {isLoading ? (
        showSkeleton ? <DataGridSkeleton /> : null
      ) : isError || !data ? (
        <ErrorState title="Backups unavailable" actions={<Button onClick={() => void refetch()}>Retry</Button>} />
      ) : (
        <>
          <DataGrid
            ariaLabel="Backups"
            columns={columns}
            items={data.backups}
            getRowKey={(backup) => backup.name}
            emptyContent={(
              <EmptyState
                title="No backups yet"
                description="Discogenius makes one every week."
                icon={<DocumentDatabase24Regular />}
              />
            )}
          />
          <Text size={200} className={styles.note}>
            {data.retentionDays > 0
              ? `Discogenius makes a backup every week and keeps the newest ${data.kept} (up to ${data.retentionDays} days old), in ${data.folder}.`
              : `Discogenius makes a backup every week and keeps the newest ${data.kept}, in ${data.folder}.`}
          </Text>
          <BackupRetentionSettings />
        </>
      )}
      <ConfirmDialog
        open={question !== null}
        busy={busy}
        title={question?.action === "restore" ? "Restore this backup?" : "Delete this backup?"}
        confirm={{ children: question?.action === "restore" ? "Restore" : "Delete" }}
        onCancel={() => setQuestion(null)}
        onConfirm={() => {
          if (!question) return;
          const { action, backup } = question;
          void run(() => (action === "restore" ? api.restoreBackup(backup.name) : api.deleteBackup(backup.name)));
        }}
      >
        {question?.action === "restore"
          ? `Your library, choices, history and settings go back to ${formatTime(question.backup.time)} when Discogenius restarts. Music files stay where they are. The database of today becomes a backup, so you can go back.`
          : question ? `The backup of ${formatTime(question.backup.time)} is removed for good.` : null}
      </ConfirmDialog>
    </div>
  );
}
