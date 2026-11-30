import { useState } from "react";
import {
  Button,
  Card,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Spinner,
  Text,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/services/api";
import { useToast } from "@/hooks/useToast";
import { dispatchActivityRefresh } from "@/utils/appEvents";

type MaintenanceReport = {
  commandId: number;
  status: string;
  mode: "preview" | "apply";
  progress: { cursor: number; total: number; checked: number; actionable: number; collisions: number } | null;
  sample: Array<{ artistId: string; from: string; to: string }>;
  error: string | null;
};

type UnmappedPreview = {
  total: number;
  files: Array<{ id: number; filePath: string; reason: string | null; extension: string; libraryRoot: string }>;
};

type OrphanPreview = {
  inventoryCommandId: number;
  entries: Array<{ path: string; reason: string; eligible: boolean }>;
  nextCursor: string | null;
};

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    padding: tokens.spacingHorizontalL,
  },
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
  },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
  },
  sample: {
    margin: 0,
    paddingLeft: tokens.spacingHorizontalL,
    color: tokens.colorNeutralForeground2,
  },
});

function isRunning(status: string | undefined) {
  return status === "queued" || status === "started";
}

export function LibraryMaintenancePanel() {
  const styles = useStyles();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [renameCommandId, setRenameCommandId] = useState<number | null>(null);
  const [retagCommandId, setRetagCommandId] = useState<number | null>(null);
  const [confirmUnmapped, setConfirmUnmapped] = useState(false);
  const [confirmOrphans, setConfirmOrphans] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const renameReport = useQuery({
    queryKey: ["library-rename", renameCommandId],
    enabled: renameCommandId != null,
    queryFn: () => api.getLibraryRenameCommand(renameCommandId!) as Promise<MaintenanceReport>,
    refetchInterval: (query) => isRunning(query.state.data?.status) ? 2000 : false,
  });
  const retagReport = useQuery({
    queryKey: ["library-retag", retagCommandId],
    enabled: retagCommandId != null,
    queryFn: () => api.getLibraryRetagCommand(retagCommandId!) as Promise<MaintenanceReport>,
    refetchInterval: (query) => isRunning(query.state.data?.status) ? 2000 : false,
  });
  const unmappedPreview = useQuery({
    queryKey: ["unmapped-delete-preview"],
    enabled: false,
    queryFn: () => api.previewUnmappedDeletion(),
  });
  const orphanPreview = useQuery({
    queryKey: ["orphan-delete-preview"],
    enabled: false,
    queryFn: async () => {
      const latest = await api.latestCleanupInventory();
      const page = await api.previewLibraryCleanup(latest.inventoryCommandId) as Omit<OrphanPreview, "inventoryCommandId">;
      return { inventoryCommandId: latest.inventoryCommandId, ...page };
    },
  });

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    try {
      await action();
      dispatchActivityRefresh();
    } catch (error) {
      toast({
        title: label,
        description: error instanceof Error ? error.message : "The request failed.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  }

  const renameReady = renameReport.data?.status === "completed" && renameReport.data.mode === "preview";
  const retagReady = retagReport.data?.status === "completed" && retagReport.data.mode === "preview";
  const unmapped = unmappedPreview.data as UnmappedPreview | undefined;
  const orphans = orphanPreview.data as OrphanPreview | undefined;
  const orphanEligible = orphans?.entries.filter((entry) => entry.eligible) ?? [];

  return (
    <Card className={styles.card}>
      <Text weight="semibold">Library maintenance</Text>
      <Text size={200}>
        Previews run in the background, one artist at a time, and stay behind downloads.
      </Text>

      <div className={styles.section}>
        <div className={styles.row}>
          <Button
            appearance="secondary"
            icon={isRunning(renameReport.data?.status) ? <Spinner size="tiny" /> : undefined}
            disabled={busy != null || isRunning(renameReport.data?.status)}
            onClick={() => void run("Rename preview", async () => {
              const queued = await api.queueLibraryRenamePreview();
              setRenameCommandId(queued.commandId);
              await queryClient.invalidateQueries({ queryKey: ["library-rename", queued.commandId] });
            })}
          >
            Preview rename
          </Button>
          <Button
            appearance="primary"
            disabled={!renameReady || busy != null}
            onClick={() => void run("Rename library", async () => {
              if (!renameReport.data) return;
              const queued = await api.queueLibraryRename(renameReport.data.commandId);
              setRenameCommandId(queued.commandId);
            })}
          >
            Rename library
          </Button>
        </div>
        <ReportLine report={renameReport.data} noun={renameReport.data?.mode === "apply" ? "renamed" : "to rename"} />
      </div>

      <div className={styles.section}>
        <div className={styles.row}>
          <Button
            appearance="secondary"
            icon={isRunning(retagReport.data?.status) ? <Spinner size="tiny" /> : undefined}
            disabled={busy != null || isRunning(retagReport.data?.status)}
            onClick={() => void run("Retag preview", async () => {
              const queued = await api.queueLibraryRetagPreview();
              setRetagCommandId(queued.commandId);
              await queryClient.invalidateQueries({ queryKey: ["library-retag", queued.commandId] });
            })}
          >
            Preview retag
          </Button>
          <Button
            appearance="primary"
            disabled={!retagReady || busy != null}
            onClick={() => void run("Retag library", async () => {
              if (!retagReport.data) return;
              const queued = await api.queueLibraryRetag(retagReport.data.commandId);
              setRetagCommandId(queued.commandId);
            })}
          >
            Retag library
          </Button>
        </div>
        <ReportLine report={retagReport.data} noun={retagReport.data?.mode === "apply" ? "retagged" : "to retag"} />
      </div>

      <div className={styles.section}>
        <div className={styles.row}>
          <Button
            appearance="secondary"
            disabled={busy != null}
            onClick={() => void run("Unmapped preview", async () => {
              await unmappedPreview.refetch();
            })}
          >
            Preview unmapped files
          </Button>
          <Button
            appearance="primary"
            disabled={!unmapped || unmapped.total === 0 || busy != null}
            onClick={() => setConfirmUnmapped(true)}
          >
            Delete unmapped files
          </Button>
        </div>
        {unmapped ? (
          <Text size={200}>
            {unmapped.total} unmapped file{unmapped.total === 1 ? "" : "s"}, including spatial audio.
          </Text>
        ) : null}
        {unmapped && unmapped.files.length > 0 ? (
          <ul className={styles.sample}>
            {unmapped.files.slice(0, 8).map((file) => (
              <li key={file.id}><Text size={200}>{file.filePath}</Text></li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className={styles.section}>
        <div className={styles.row}>
          <Button
            appearance="secondary"
            disabled={busy != null}
            onClick={() => void run("Orphan preview", async () => {
              await orphanPreview.refetch();
            })}
          >
            Preview orphan files
          </Button>
          <Button
            appearance="primary"
            disabled={!orphans || orphanEligible.length === 0 || busy != null}
            onClick={() => setConfirmOrphans(true)}
          >
            Delete orphan files
          </Button>
        </div>
        {orphans ? (
          <Text size={200}>
            {orphanEligible.length} of {orphans.entries.length} shown files can be deleted.
            {orphans.nextCursor ? " More files follow this page." : ""}
          </Text>
        ) : null}
      </div>

      <Dialog open={confirmUnmapped} onOpenChange={(_, data) => setConfirmUnmapped(data.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Delete unmapped files</DialogTitle>
            <DialogContent>
              <Text>
                Delete all {unmapped?.total ?? 0} unmapped files, including spatial audio. This cannot be undone.
              </Text>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setConfirmUnmapped(false)}>Cancel</Button>
              <Button appearance="primary" onClick={() => {
                setConfirmUnmapped(false);
                void run("Delete unmapped files", async () => {
                  await api.applyUnmappedDeletion();
                  await unmappedPreview.refetch();
                });
              }}>
                Delete
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      <Dialog open={confirmOrphans} onOpenChange={(_, data) => setConfirmOrphans(data.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Delete orphan files</DialogTitle>
            <DialogContent>
              <Text>
                Delete unowned files and unresolved sidecars from the latest library scan. Files sitting next to an unmapped track are kept.
              </Text>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setConfirmOrphans(false)}>Cancel</Button>
              <Button appearance="primary" onClick={() => {
                setConfirmOrphans(false);
                if (!orphans) return;
                void run("Delete orphan files", async () => {
                  await api.applyLibraryCleanup(orphans.inventoryCommandId);
                  dispatchActivityRefresh();
                });
              }}>
                Delete
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </Card>
  );
}

function ReportLine({ report, noun }: { report: MaintenanceReport | undefined; noun: string }) {
  if (!report) return null;
  const progress = report.progress;
  if (report.status === "failed") {
    return <Text size={200}>{report.error || "The command failed."}</Text>;
  }
  if (!progress) {
    return <Text size={200}>{report.status === "queued" ? "Queued." : "Starting."}</Text>;
  }
  return (
    <Text size={200}>
      {progress.cursor}/{progress.total} artists, {progress.actionable} file(s) {noun}, {progress.checked} checked.
      {report.status === "completed" ? (report.mode === "preview" ? " Preview is ready." : " Done.") : ""}
    </Text>
  );
}
