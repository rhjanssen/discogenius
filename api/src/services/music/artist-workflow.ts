import { CommandTrigger } from "../commands/command-trigger.js";
import {CommandNames} from "../commands/command-names.js";
import {CommandQueueManager} from "../commands/command-queue-manager.js";
import type { RescanFoldersCommand } from "../commands/command-bodies.js";

export type ArtistWorkflow =
  | "metadata-refresh"
  | "refresh-scan"
  | "library-scan"
  | "curation"
  | "monitoring-intake"
  | "full-monitoring";

export const ARTIST_WORKFLOW_PRIORITY = {
  MONITORED_BATCH_BASE: -1,
  CREDITED_CATALOG_BASE: -10,
} as const;

export function nextArtistWorkflowPriority(priority?: number | null): number {
  const normalized = Number(priority);
  return Number.isFinite(normalized) ? normalized + 1 : 1;
}

type WorkflowPhases = {
  monitorArtist: boolean;
  refreshMetadata: boolean;
  scanLibrary: boolean;
  backfillMetadata: boolean;
  curate: boolean;
  queueDownloads: boolean;
};

const WORKFLOW_PHASES: Record<ArtistWorkflow, WorkflowPhases> = {
  "metadata-refresh": {
    monitorArtist: false,
    refreshMetadata: true,
    scanLibrary: false,
    backfillMetadata: false,
    curate: false,
    queueDownloads: false,
  },
  "refresh-scan": {
    monitorArtist: false,
    refreshMetadata: true,
    scanLibrary: true,
    backfillMetadata: false,
    curate: false,
    queueDownloads: false,
  },
  "library-scan": {
    monitorArtist: false,
    refreshMetadata: false,
    scanLibrary: true,
    backfillMetadata: false,
    curate: false,
    queueDownloads: false,
  },
  curation: {
    monitorArtist: false,
    refreshMetadata: false,
    scanLibrary: false,
    backfillMetadata: false,
    curate: true,
    queueDownloads: false,
  },
  // Lidarr SearchForMissingAlbums after add+scan: monitored intake ends by
  // emitting ARTIST_CURATED; its listener queues DownloadMissing for that artist.
  "monitoring-intake": {
    monitorArtist: true,
    refreshMetadata: true,
    scanLibrary: true,
    backfillMetadata: true,
    curate: true,
    queueDownloads: true,
  },
  "full-monitoring": {
    monitorArtist: true,
    refreshMetadata: true,
    scanLibrary: true,
    backfillMetadata: true,
    curate: true,
    queueDownloads: true,
  },
};

export function isArtistWorkflow(value: unknown): value is ArtistWorkflow {
  return typeof value === "string" && value in WORKFLOW_PHASES;
}

/**
 * Phases for a workflow, validated.
 *
 * Command payloads are persisted JSON, so a stale, hand-queued or
 * partially-migrated row can carry a workflow this build does not know. Returning
 * `undefined` for that case surfaced three frames later as
 * "Cannot read properties of undefined (reading 'scanLibrary')", which names
 * neither the command nor the bad value. Fail here, where both are in hand.
 */
export function getArtistWorkflowPhases(workflow: ArtistWorkflow): WorkflowPhases {
  const phases = WORKFLOW_PHASES[workflow];
  if (!phases) {
    throw new Error(
      `Unknown artist workflow ${JSON.stringify(workflow)}; expected one of ${Object.keys(WORKFLOW_PHASES).join(", ")}`,
    );
  }
  return phases;
}

export function buildRefreshArtistCommand(params: {
  artistId: string;
  artistName: string;
  workflow: ArtistWorkflow;
  forceUpdate?: boolean;
  monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
}) {
  const phases = getArtistWorkflowPhases(params.workflow);
  const hydrateCatalog = phases.refreshMetadata;
  const hydrateAlbumTracks = phases.curate || phases.backfillMetadata || phases.queueDownloads;
  return {
    artistId: params.artistId,
    artistName: params.artistName,
    workflow: params.workflow,
    monitorArtist: phases.monitorArtist,
    monitorAlbums: hydrateAlbumTracks,
    hydrateCatalog,
    hydrateAlbumTracks,
    scanLibrary: phases.scanLibrary,
    forceUpdate: Boolean(params.forceUpdate),
    monitoringCycle: params.monitoringCycle,
  };
}

export function buildArtistWorkflowEntryJob(params: {
  artistId: string;
  artistName: string;
  workflow: ArtistWorkflow;
  forceUpdate?: boolean;
  monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
}) {
  switch (params.workflow) {
    case "metadata-refresh":
    case "refresh-scan":
    case "monitoring-intake":
    case "full-monitoring":
      return {
        type: CommandNames.RefreshArtist,
        payload: buildRefreshArtistCommand({
          artistId: params.artistId,
          artistName: params.artistName,
          workflow: params.workflow,
          forceUpdate: params.forceUpdate,
          monitoringCycle: params.monitoringCycle,
        }),
      };
    case "library-scan":
      return {
        type: CommandNames.RescanFolders,
        payload: buildRescanFoldersCommand({
          artistId: params.artistId,
          artistName: params.artistName,
          workflow: params.workflow,
        }),
      };
    case "curation":
      return {
        type: CommandNames.CurateArtist,
        payload: buildCurateArtistCommand({
          artistId: params.artistId,
          artistName: params.artistName,
          workflow: params.workflow,
        }),
      };
  }
}

export function queueArtistWorkflow(params: {
  artistId: string;
  artistName: string;
  workflow: ArtistWorkflow;
  forceUpdate?: boolean;
  monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
  priority?: number;
  trigger?: number;
}) {
  const { type, payload } = buildArtistWorkflowEntryJob(params);
  return CommandQueueManager.push(
    type,
    payload,
    params.artistId,
    params.priority ?? 0,
    params.trigger ?? CommandTrigger.Unspecified,
  );
}

export function queueArtistIntake(params: {
  artistId: string;
  artistName: string;
  monitored: boolean;
  forceUpdate?: boolean;
  monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
  priority?: number;
  trigger?: number;
}) {
  return queueArtistWorkflow({
    artistId: params.artistId,
    artistName: params.artistName,
    workflow: params.monitored ? "monitoring-intake" : "metadata-refresh",
    forceUpdate: params.forceUpdate,
    monitoringCycle: params.monitoringCycle,
    priority: params.priority,
    trigger: params.trigger,
  });
}

export function buildRescanFoldersCommand(params: {
  artistId: string;
  artistName: string;
  workflow: Extract<ArtistWorkflow, "refresh-scan" | "library-scan" | "monitoring-intake" | "full-monitoring">;
  monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
  filter?: RescanFoldersCommand["filter"];
}) {
  const phases = getArtistWorkflowPhases(params.workflow);
  return {
    artistId: params.artistId,
    artistIds: [params.artistId],
    artistName: params.artistName,
    workflow: params.workflow,
    skipCuration: !phases.curate,
    // Sidecar cover/NFO/lyrics belong to disk scan. Do not inherit the
    // catalog `backfillMetadata` phase — that skipped NFO on library-scan
    // and Refresh & Scan while organize still wrote sidecars on download.
    skipMetadataBackfill: false,
    filter: params.filter,
    monitoringCycle: params.monitoringCycle,
  };
}

export function buildCurateArtistCommand(params: {
  artistId: string;
  artistName: string;
  workflow: Extract<ArtistWorkflow, "curation" | "monitoring-intake" | "full-monitoring">;
  monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
}) {
  getArtistWorkflowPhases(params.workflow);
  return {
    artistId: params.artistId,
    artistName: params.artistName,
    workflow: params.workflow,
    monitoringCycle: params.monitoringCycle,
  };
}

export function getArtistWorkflowLabel(workflow: unknown): string | null {
  switch (workflow) {
    case "metadata-refresh":
      return "Metadata refresh";
    case "refresh-scan":
      return "Library refresh";
    case "library-scan":
      return "Library scan";
    case "curation":
      return "Curation";
    case "monitoring-intake":
      return "Monitoring";
    case "full-monitoring":
      return "Monitoring";
    default:
      return null;
  }
}
