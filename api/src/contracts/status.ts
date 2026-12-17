import {
  expectArray,
  expectBoolean,
  expectIdentifierString,
  expectNullableString,
  expectNumber,
  expectOptionalNumber,
  expectOptionalString,
  expectRecord,
  expectString,
} from "./runtime.js";

export type QueueItemStatusContract = "queued" | "started" | "downloading" | "completed" | "failed" | "cancelled";
export type QueueStageContract = "download" | "import";
export type DownloadTrackStatusContract = "queued" | "downloading" | "completed" | "error" | "skipped";
export type DownloadStateContract =
  | "queued"
  | "downloading"
  | "completed"
  | "failed"
  | "paused"
  | "importPending"
  | "importing"
  | "importFailed";
export type DownloadOutcomeContract = "ok" | "completedWithWarning";
export type DownloadContentTypeContract = "track" | "video" | "album";

export type DownloadTrackImportStatusContract = "imported" | "missing" | "failed";

export type FailureCategoryContract =
  | "unavailable"
  | "account"
  | "quality"
  | "rate-limit"
  | "network"
  | "interrupted"
  | "import"
  | "storage"
  | "unknown";

/** A failure as a person should read it. The server derives it once from the
 * stored error text; `detail` keeps that text for diagnosis. */
export interface FailureNoticeContract {
  category: FailureCategoryContract;
  /** One sentence, short enough for a card. */
  summary: string;
  /** What the person can do next, when there is something useful to do. */
  hint: string | null;
  /** An in-app place that fixes the cause, e.g. the provider sign-in page. */
  action: { label: string; href: string } | null;
  detail: string;
}

export interface DownloadTrackProgressContract {
  title: string;
  trackNum?: number;
  volumeNum?: number;
  status: DownloadTrackStatusContract;
  /** Per-track import outcome (`imported`, `missing`, `failed`) when an import has completed. */
  importStatus?: DownloadTrackImportStatusContract;
  /** Failure or missing reason for this track when applicable. */
  reason?: string;
  /**
   * Provider track id (tiddl stages files as `{providerTrackId}.ext`). The
   * hard link for per-track state. The tiddl wrapper emits this for native
   * progress events; title matching is only a fallback for legacy/partial
   * events.
   */
  providerTrackId?: string;
}

export interface QueueItemContract {
  id: number;
  url: string | null;
  type: DownloadContentTypeContract;
  queuePosition?: number;
  quality?: string | null;
  slot?: string | null;
  stage?: QueueStageContract;
  /** Streaming provider id (`tidal`, `apple-music`). Distinct from providerId, the resource id. */
  provider?: string | null;
  providerId: string | null;
  path: string | null;
  status: QueueItemStatusContract;
  progress: number;
  error: string | null;
  failure?: FailureNoticeContract | null;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  title?: string;
  artist?: string;
  cover?: string | null;
  album_id?: string | null;
  album_title?: string | null;
  /** Canonical video recording id when type === "video". */
  media_id?: string | null;
  currentFileNum?: number;
  totalFiles?: number;
  currentTrack?: string;
  currentProviderTrackId?: string;
  currentTrackNum?: number;
  currentVolumeNum?: number;
  trackProgress?: number;
  trackStatus?: DownloadTrackStatusContract;
  statusMessage?: string;
  speed?: string;
  eta?: string;
  size?: number;
  sizeleft?: number;
  state?: DownloadStateContract;
  /** Soft success after provider fallback — UI warning, not a failure. */
  outcome?: DownloadOutcomeContract;
  warningMessage?: string | null;
  tracks?: DownloadTrackProgressContract[];
  ref_key?: string | null;
  plan_id?: number | null;
  edition_id?: number | null;
}

export interface QueueListResponseContract {
  items: QueueItemContract[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor?: string | null;
}

export interface TaskQueueStatContract {
  type: string;
  status: string;
  count: number;
}

export interface QueueStatusContract {
  isPaused: boolean;
  /** True when this runtime never downloads (DISCOGENIUS_DISABLE_DOWNLOADS=1); pause and resume are refused. */
  downloadsDisabled: boolean;
  recoveryMessage?: string;
  processing: boolean;
  currentJobId?: number;
  currentProviderId?: string;
  currentType?: string;
  stats?: TaskQueueStatContract[];
}

export interface DownloadProgressContract {
  jobId: number;
  providerId: string;
  type: DownloadContentTypeContract;
  quality?: string | null;
  title?: string;
  artist?: string;
  cover?: string | null;
  /** 0-100 when known. Null/omit when the downloader has no file-level progress. */
  progress?: number | null;
  speed?: string;
  eta?: string;
  currentFile?: string;
  totalFiles?: number;
  currentFileNum?: number;
  currentTrack?: string;
  currentProviderTrackId?: string;
  currentTrackNum?: number;
  currentVolumeNum?: number;
  trackProgress?: number;
  trackStatus?: DownloadTrackStatusContract;
  statusMessage?: string;
  state?: DownloadStateContract;
  tracks?: DownloadTrackProgressContract[];
  size?: number;
  sizeleft?: number;
}

export interface DownloadStartedEventContract {
  jobId: number;
  providerId: string;
  type: DownloadContentTypeContract;
  quality?: string | null;
  title?: string;
  artist?: string;
  cover?: string | null;
}

export interface DownloadCompletedEventContract extends DownloadStartedEventContract {
  path?: string;
}

export interface DownloadFailedEventContract extends DownloadStartedEventContract {
  error: string;
}

export interface ActivityJobContract {
  id: number | string;
  type: string;
  description: string;
  queuePosition?: number;
  progress?: number;
  startTime: number;
  endTime?: number;
  status?: string;
  statusMessage?: string;
  error?: string;
  failure?: FailureNoticeContract | null;
  trigger?: number;
  payload?: unknown;
  /** Soft-success warning (e.g. provider fallback) — completed, not failed. */
  outcome?: DownloadOutcomeContract;
  warningMessage?: string | null;
  /** Milliseconds per work phase (scan, refresh, download); `totalMs` is the whole command's work. */
  phaseTimings?: Record<string, number>;
}

export interface ActivityListResponseContract {
  items: ActivityJobContract[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface CommandStatsBucketContract {
  queued?: number;
  started?: number;
  failed?: number;
}

export interface CommandStatsContract {
  downloads?: CommandStatsBucketContract;
  scans?: CommandStatsBucketContract;
  other?: CommandStatsBucketContract;
}

export interface RunningCommandContract {
  id: number;
  type: string;
  name: string;
  isExclusive: boolean;
  isTypeExclusive: boolean;
  requiresDiskAccess: boolean;
}

export interface RateLimitMetricsContract {
  currentIntervalMs: number;
  consecutiveSuccesses: number;
  recent429Rate: string;
  rateLimitUntil?: string | null;
}

export interface ActivitySummaryContract {
  queued: number;
  started: number;
  history: number;
}

export interface StatusOverviewContract {
  activity: ActivitySummaryContract;
  taskQueueStats: TaskQueueStatContract[];
  commandStats: CommandStatsContract;
  runningCommands?: RunningCommandContract[];
  rateLimitMetrics?: RateLimitMetricsContract;
}

const FAILURE_CATEGORIES: readonly FailureCategoryContract[] = [
  "unavailable", "account", "quality", "rate-limit", "network", "interrupted", "import", "storage", "unknown",
];

function parseFailureNoticeContract(value: unknown, label: string): FailureNoticeContract | null | undefined {
  if (value === undefined || value === null) return value;
  const record = expectRecord(value, label);
  const category = expectString(record.category, `${label}.category`);
  if (!FAILURE_CATEGORIES.includes(category as FailureCategoryContract)) {
    throw new Error(`${label}.category must be a known failure category`);
  }
  const action = record.action === null || record.action === undefined
    ? null
    : (() => {
      const actionRecord = expectRecord(record.action, `${label}.action`);
      return {
        label: expectString(actionRecord.label, `${label}.action.label`),
        href: expectString(actionRecord.href, `${label}.action.href`),
      };
    })();
  return {
    category: category as FailureCategoryContract,
    summary: expectString(record.summary, `${label}.summary`),
    hint: expectNullableString(record.hint, `${label}.hint`) ?? null,
    action,
    detail: expectString(record.detail, `${label}.detail`),
  };
}

function parseDownloadTrackProgressContract(value: unknown, index: number, label: string): DownloadTrackProgressContract {
  const record = expectRecord(value, `${label}[${index}]`);
  const status = expectString(record.status, `${label}[${index}].status`);
  if (!["queued", "downloading", "completed", "error", "skipped"].includes(status)) {
    throw new Error(`${label}[${index}].status must be a known download track status`);
  }
  const importStatus = expectOptionalString(record.importStatus, `${label}[${index}].importStatus`);
  if (importStatus !== undefined && !["imported", "missing", "failed"].includes(importStatus)) {
    throw new Error(`${label}[${index}].importStatus must be imported, missing, or failed`);
  }

  return {
    title: expectString(record.title, `${label}[${index}].title`),
    trackNum: expectOptionalNumber(record.trackNum, `${label}[${index}].trackNum`),
    volumeNum: expectOptionalNumber(record.volumeNum, `${label}[${index}].volumeNum`),
    status: status as DownloadTrackStatusContract,
    importStatus: importStatus as DownloadTrackImportStatusContract | undefined,
    reason: expectOptionalString(record.reason, `${label}[${index}].reason`),
    providerTrackId: expectOptionalString(record.providerTrackId, `${label}[${index}].providerTrackId`),
  };
}

function parseTaskQueueStatContract(value: unknown, index: number): TaskQueueStatContract {
  const label = `taskQueueStats[${index}]`;
  const record = expectRecord(value, label);
  const typeValue = record.type ?? record.name;
  return {
    type: expectString(typeValue, `${label}.type`),
    status: expectString(record.status, `${label}.status`),
    count: expectNumber(record.count, `${label}.count`),
  };
}

function parseQueueItemContract(value: unknown, index: number): QueueItemContract {
  const label = `queue.items[${index}]`;
  const record = expectRecord(value, label);
  const type = expectString(record.type, `${label}.type`);
  const status = expectString(record.status, `${label}.status`);
  const stage = record.stage === undefined ? undefined : expectString(record.stage, `${label}.stage`);
  const trackStatus = expectOptionalString(record.trackStatus, `${label}.trackStatus`);
  const state = expectOptionalString(record.state, `${label}.state`);

  return {
    id: expectNumber(record.id, `${label}.id`),
    url: expectNullableString(record.url, `${label}.url`) ?? null,
    type: type as DownloadContentTypeContract,
    queuePosition: expectOptionalNumber(record.queuePosition, `${label}.queuePosition`),
    quality: expectNullableString(record.quality, `${label}.quality`),
    slot: expectNullableString(record.slot, `${label}.slot`) ?? null,
    stage: stage as QueueStageContract | undefined,
    provider: expectNullableString(record.provider, `${label}.provider`) ?? null,
    providerId: expectNullableString(record.providerId, `${label}.providerId`) ?? null,
    path: expectNullableString(record.path, `${label}.path`) ?? null,
    status: status as QueueItemStatusContract,
    progress: expectNumber(record.progress, `${label}.progress`),
    error: expectNullableString(record.error, `${label}.error`) ?? null,
    failure: parseFailureNoticeContract(record.failure, `${label}.failure`),
    created_at: expectString(record.created_at, `${label}.created_at`),
    updated_at: expectString(record.updated_at, `${label}.updated_at`),
    started_at: expectNullableString(record.started_at, `${label}.started_at`),
    completed_at: expectNullableString(record.completed_at, `${label}.completed_at`),
    title: expectOptionalString(record.title, `${label}.title`),
    artist: expectOptionalString(record.artist, `${label}.artist`),
    cover: expectNullableString(record.cover, `${label}.cover`),
    album_id: expectNullableString(record.album_id, `${label}.album_id`),
    album_title: expectNullableString(record.album_title, `${label}.album_title`),
    media_id: expectNullableString(record.media_id, `${label}.media_id`),
    currentFileNum: expectOptionalNumber(record.currentFileNum, `${label}.currentFileNum`),
    totalFiles: expectOptionalNumber(record.totalFiles, `${label}.totalFiles`),
    currentTrack: expectOptionalString(record.currentTrack, `${label}.currentTrack`),
    currentProviderTrackId: expectOptionalString(record.currentProviderTrackId, `${label}.currentProviderTrackId`),
    currentTrackNum: expectOptionalNumber(record.currentTrackNum, `${label}.currentTrackNum`),
    currentVolumeNum: expectOptionalNumber(record.currentVolumeNum, `${label}.currentVolumeNum`),
    trackProgress: expectOptionalNumber(record.trackProgress, `${label}.trackProgress`),
    trackStatus: trackStatus as DownloadTrackStatusContract | undefined,
    statusMessage: expectOptionalString(record.statusMessage, `${label}.statusMessage`),
    speed: expectOptionalString(record.speed, `${label}.speed`),
    eta: expectOptionalString(record.eta, `${label}.eta`),
    size: expectOptionalNumber(record.size, `${label}.size`),
    sizeleft: expectOptionalNumber(record.sizeleft, `${label}.sizeleft`),
    state: state as DownloadStateContract | undefined,
    outcome: (() => {
      const outcome = expectOptionalString(record.outcome, `${label}.outcome`);
      if (outcome === undefined) return undefined;
      if (outcome !== "ok" && outcome !== "completedWithWarning") {
        throw new Error(`${label}.outcome must be a known download outcome`);
      }
      return outcome as DownloadOutcomeContract;
    })(),
    warningMessage: expectNullableString(record.warningMessage, `${label}.warningMessage`),
    tracks: record.tracks === undefined
      ? undefined
      : expectArray(record.tracks, `${label}.tracks`, (item, trackIndex) =>
        parseDownloadTrackProgressContract(item, trackIndex, `${label}.tracks`)),
    ref_key: expectNullableString(record.ref_key, `${label}.ref_key`),
    plan_id: expectOptionalNumber(record.plan_id, `${label}.plan_id`),
    edition_id: expectOptionalNumber(record.edition_id, `${label}.edition_id`),
  };
}

function parseActivityJobContract(value: unknown, index: number, label: string): ActivityJobContract {
  const record = expectRecord(value, `${label}[${index}]`);
  const itemLabel = `${label}[${index}]`;
  return {
    id: typeof record.id === "number" ? record.id : expectIdentifierString(record.id, `${itemLabel}.id`),
    type: expectString(record.type, `${itemLabel}.type`),
    description: expectString(record.description, `${itemLabel}.description`),
    queuePosition: expectOptionalNumber(record.queuePosition, `${itemLabel}.queuePosition`),
    progress: expectOptionalNumber(record.progress, `${itemLabel}.progress`),
    startTime: expectNumber(record.startTime, `${itemLabel}.startTime`),
    endTime: expectOptionalNumber(record.endTime, `${itemLabel}.endTime`),
    status: expectOptionalString(record.status, `${itemLabel}.status`),
    statusMessage: expectOptionalString(record.statusMessage, `${itemLabel}.statusMessage`),
    error: expectOptionalString(record.error, `${itemLabel}.error`),
    failure: parseFailureNoticeContract(record.failure, `${itemLabel}.failure`),
    trigger: expectOptionalNumber(record.trigger, `${itemLabel}.trigger`),
    payload: record.payload,
    outcome: (() => {
      const outcome = expectOptionalString(record.outcome, `${itemLabel}.outcome`);
      if (outcome === undefined) return undefined;
      if (outcome !== "ok" && outcome !== "completedWithWarning") {
        throw new Error(`${itemLabel}.outcome must be a known download outcome`);
      }
      return outcome as DownloadOutcomeContract;
    })(),
    warningMessage: expectNullableString(record.warningMessage, `${itemLabel}.warningMessage`),
    phaseTimings: record.phaseTimings === undefined
      ? undefined
      : Object.fromEntries(Object.entries(expectRecord(record.phaseTimings, `${itemLabel}.phaseTimings`))
        .map(([phase, ms]) => [phase, expectNumber(ms, `${itemLabel}.phaseTimings.${phase}`)])),
  };
}

function parseCommandStatsBucketContract(value: unknown, label: string): CommandStatsBucketContract {
  const record = expectRecord(value, label);
  return {
    queued: expectOptionalNumber(record.queued, `.queued`),
    started: expectOptionalNumber(record.started, `.started`),
    failed: expectOptionalNumber(record.failed, `${label}.failed`),
  };
}

function parseRunningCommandContract(value: unknown, index: number): RunningCommandContract {
  const label = `runningCommands[${index}]`;
  const record = expectRecord(value, label);
  return {
    id: expectNumber(record.id, `${label}.id`),
    type: expectString(record.type, `${label}.type`),
    name: expectString(record.name, `${label}.name`),
    isExclusive: expectBoolean(record.isExclusive, `${label}.isExclusive`),
    isTypeExclusive: expectBoolean(record.isTypeExclusive, `${label}.isTypeExclusive`),
    requiresDiskAccess: expectBoolean(record.requiresDiskAccess, `${label}.requiresDiskAccess`),
  };
}

function parseRateLimitMetricsContract(value: unknown): RateLimitMetricsContract {
  const record = expectRecord(value, "rateLimitMetrics");
  return {
    currentIntervalMs: expectNumber(record.currentIntervalMs, "rateLimitMetrics.currentIntervalMs"),
    consecutiveSuccesses: expectNumber(record.consecutiveSuccesses, "rateLimitMetrics.consecutiveSuccesses"),
    recent429Rate: expectString(record.recent429Rate, "rateLimitMetrics.recent429Rate"),
    rateLimitUntil: expectNullableString(record.rateLimitUntil, "rateLimitMetrics.rateLimitUntil"),
  };
}

function parseActivitySummaryContract(value: unknown): ActivitySummaryContract {
  const record = expectRecord(value, "activity");
  return {
    queued: expectNumber(record.queued, "activity.queued"),
    started: expectNumber(record.started, "activity.started"),
    history: expectNumber(record.history, "activity.history"),
  };
}

export function parseQueueListResponseContract(value: unknown): QueueListResponseContract {
  const record = expectRecord(value, "queue");
  const rawItems = record.items;
  let items: QueueItemContract[];

  if (!Array.isArray(rawItems)) {
    items = [];
  } else {
    items = [];
    for (let i = 0; i < rawItems.length; i++) {
      try {
        items.push(parseQueueItemContract(rawItems[i], i));
      } catch (err) {
        // Skip malformed items instead of crashing the entire parse.
        // This prevents a single bad row from hiding the entire queue.
        if (typeof process !== "undefined" && process.env?.NODE_ENV !== "production") {
          console.warn(`[parseQueueListResponseContract] skipping queue.items[${i}]:`, err);
        }
      }
    }
  }

  return {
    items,
    total: expectNumber(record.total, "queue.total"),
    limit: expectNumber(record.limit, "queue.limit"),
    offset: expectNumber(record.offset, "queue.offset"),
    hasMore: expectBoolean(record.hasMore, "queue.hasMore"),
    ...(record.nextCursor !== undefined ? { nextCursor: expectNullableString(record.nextCursor, "queue.nextCursor") } : {}),
  };
}

export function parseQueueStatusContract(value: unknown): QueueStatusContract {
  const record = expectRecord(value, "queueStatus");
  return {
    isPaused: expectBoolean(record.isPaused, "queueStatus.isPaused"),
    downloadsDisabled: expectBoolean(record.downloadsDisabled, "queueStatus.downloadsDisabled"),
    recoveryMessage: expectOptionalString(record.recoveryMessage, "queueStatus.recoveryMessage"),
    processing: expectBoolean(record.processing, "queueStatus.processing"),
    currentJobId: expectOptionalNumber(record.currentJobId, "queueStatus.currentJobId"),
    currentProviderId: expectOptionalString(record.currentProviderId, "queueStatus.currentProviderId"),
    currentType: expectOptionalString(record.currentType, "queueStatus.currentType"),
    stats: record.stats === undefined ? undefined : expectArray(record.stats, "queueStatus.stats", parseTaskQueueStatContract),
  };
}

export function parseActivityListResponseContract(value: unknown): ActivityListResponseContract {
  const record = expectRecord(value, "activityList");
  return {
    items: expectArray(record.items, "activityList.items", (item, index) =>
      parseActivityJobContract(item, index, "activityList.items")),
    total: expectNumber(record.total, "activityList.total"),
    limit: expectNumber(record.limit, "activityList.limit"),
    offset: expectNumber(record.offset, "activityList.offset"),
    hasMore: expectBoolean(record.hasMore, "activityList.hasMore"),
  };
}

export function parseDownloadProgressContract(value: unknown): DownloadProgressContract {
  const record = expectRecord(value, "downloadProgress");
  const type = expectString(record.type, "downloadProgress.type");
  const trackStatus = expectOptionalString(record.trackStatus, "downloadProgress.trackStatus");
  const state = expectOptionalString(record.state, "downloadProgress.state");

  return {
    jobId: expectNumber(record.jobId, "downloadProgress.jobId"),
    providerId: expectIdentifierString(record.providerId, "downloadProgress.providerId"),
    type: type as DownloadContentTypeContract,
    quality: expectNullableString(record.quality, "downloadProgress.quality"),
    title: expectOptionalString(record.title, "downloadProgress.title"),
    artist: expectOptionalString(record.artist, "downloadProgress.artist"),
    cover: expectNullableString(record.cover, "downloadProgress.cover"),
    progress: record.progress == null
      ? null
      : expectOptionalNumber(record.progress, "downloadProgress.progress") ?? null,
    speed: expectOptionalString(record.speed, "downloadProgress.speed"),
    eta: expectOptionalString(record.eta, "downloadProgress.eta"),
    currentFile: expectOptionalString(record.currentFile, "downloadProgress.currentFile"),
    totalFiles: expectOptionalNumber(record.totalFiles, "downloadProgress.totalFiles"),
    currentFileNum: expectOptionalNumber(record.currentFileNum, "downloadProgress.currentFileNum"),
    currentTrack: expectOptionalString(record.currentTrack, "downloadProgress.currentTrack"),
    currentProviderTrackId: expectOptionalString(record.currentProviderTrackId, "downloadProgress.currentProviderTrackId"),
    currentTrackNum: expectOptionalNumber(record.currentTrackNum, "downloadProgress.currentTrackNum"),
    currentVolumeNum: expectOptionalNumber(record.currentVolumeNum, "downloadProgress.currentVolumeNum"),
    trackProgress: expectOptionalNumber(record.trackProgress, "downloadProgress.trackProgress"),
    trackStatus: trackStatus as DownloadTrackStatusContract | undefined,
    statusMessage: expectOptionalString(record.statusMessage, "downloadProgress.statusMessage"),
    state: state as DownloadStateContract | undefined,
    tracks: record.tracks === undefined
      ? undefined
      : expectArray(record.tracks, "downloadProgress.tracks", (item, index) =>
        parseDownloadTrackProgressContract(item, index, "downloadProgress.tracks")),
    size: expectOptionalNumber(record.size, "downloadProgress.size"),
    sizeleft: expectOptionalNumber(record.sizeleft, "downloadProgress.sizeleft"),
  };
}

function parseDownloadStartedBase(value: unknown, label: string): DownloadStartedEventContract {
  const record = expectRecord(value, label);
  const type = expectString(record.type, `${label}.type`);
  return {
    jobId: expectNumber(record.jobId, `${label}.jobId`),
    providerId: expectIdentifierString(record.providerId, `${label}.providerId`),
    type: type as DownloadContentTypeContract,
    quality: expectNullableString(record.quality, `${label}.quality`),
    title: expectOptionalString(record.title, `${label}.title`),
    artist: expectOptionalString(record.artist, `${label}.artist`),
    cover: expectNullableString(record.cover, `${label}.cover`),
  };
}

export function parseDownloadStartedEventContract(value: unknown): DownloadStartedEventContract {
  return parseDownloadStartedBase(value, "downloadStarted");
}

export function parseDownloadCompletedEventContract(value: unknown): DownloadCompletedEventContract {
  const parsed = parseDownloadStartedBase(value, "downloadCompleted");
  const record = expectRecord(value, "downloadCompleted");
  return {
    ...parsed,
    path: expectOptionalString(record.path, "downloadCompleted.path"),
  };
}

export function parseDownloadFailedEventContract(value: unknown): DownloadFailedEventContract {
  const parsed = parseDownloadStartedBase(value, "downloadFailed");
  const record = expectRecord(value, "downloadFailed");
  return {
    ...parsed,
    error: expectString(record.error, "downloadFailed.error"),
  };
}

export function parseStatusOverviewContract(value: unknown): StatusOverviewContract {
  const record = expectRecord(value, "statusOverview");
  return {
    activity: parseActivitySummaryContract(record.activity),
    taskQueueStats: expectArray(record.taskQueueStats, "statusOverview.taskQueueStats", parseTaskQueueStatContract),
    commandStats: record.commandStats === undefined
      ? {}
      : (() => {
        const stats = expectRecord(record.commandStats, "statusOverview.commandStats");
        return {
          downloads: stats.downloads === undefined ? undefined : parseCommandStatsBucketContract(stats.downloads, "statusOverview.commandStats.downloads"),
          scans: stats.scans === undefined ? undefined : parseCommandStatsBucketContract(stats.scans, "statusOverview.commandStats.scans"),
          other: stats.other === undefined ? undefined : parseCommandStatsBucketContract(stats.other, "statusOverview.commandStats.other"),
        };
      })(),
    runningCommands: record.runningCommands === undefined
      ? undefined
      : expectArray(record.runningCommands, "statusOverview.runningCommands", parseRunningCommandContract),
    rateLimitMetrics: record.rateLimitMetrics === undefined
      ? undefined
      : parseRateLimitMetricsContract(record.rateLimitMetrics),
  };
}
