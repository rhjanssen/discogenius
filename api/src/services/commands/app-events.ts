import { EventEmitter } from 'events';
import { forwardEventToMain } from './worker/command-worker-protocol.js';
import type { ArtistWorkflow } from '../music/artist-workflow.js';
import type { MonitoringPassWorkflowValue } from './command-bodies.js';
import type {AnyCommandBody, CommandStatus} from "./command-model.js";
import type {CommandName} from "./command-names.js";

/**
 * Strongly typed events mapping
 */
export enum AppEvent {
    // Job Queue Events
    COMMAND_ADDED = 'command.added',
    COMMAND_UPDATED = 'command.updated',
    COMMAND_DELETED = 'command.deleted',
    QUEUE_CLEARED = 'queue.cleared',
    HISTORY_ADDED = 'history.added',

    // Scanner Events — "refresh" = metadata refresh, "scan" = disk scan.
    // metadata.ready: the canonical discography is in SQLite; provider matching follows.
    ARTIST_METADATA_READY = 'artist.metadata.ready',
    ARTIST_REFRESH_COMPLETE = 'artist.refresh.complete',
    ARTIST_SCANNED = 'artist.scanned',
    ARTIST_CURATED = 'artist.curated',

    // Config Events
    CONFIG_UPDATED = 'config.updated',

    // Canonical/library curation state changed. This is separate from config
    // and file events: selecting an Edition or Video changes monitored and
    // completion denominators even when no file or setting changed.
    LIBRARY_UPDATED = 'library.updated',

    // File Events
    FILE_ADDED = 'file.added',
    FILE_DELETED = 'file.deleted',
    FILE_UPGRADED = 'file.upgraded',

    // Provider artist-import progress (streamed to the import modal over SSE).
    // Emitted from the ImportProviderArtists command handler (on a worker) and
    // bridged to the main thread for the SSE route.
    IMPORT_ARTISTS_PROGRESS = 'import.artists.progress',

    // Provider login flipped. One event per transition (ok ↔ needs_reauth).
    PROVIDER_AUTH_CHANGED = 'provider.auth.changed',
}

export interface CommandEventPayload {
    id: number;
    type: CommandName;
    status: CommandStatus;
    progress: number;
    payload?: AnyCommandBody;
    error?: string;
}

export interface ArtistMetadataReadyEventPayload {
    commandId?: number;
    workerId?: string;
    artistId: string;
    artistName: string;
    workflow?: ArtistWorkflow;
}

// Raised when a metadata refresh completes.
export interface ArtistRefreshCompleteEventPayload {
    commandId?: number;
    workerId?: string;
    artistId: string;
    artistName: string;
    workflow?: ArtistWorkflow;
    monitoringCycle?: MonitoringPassWorkflowValue;
    scanLibrary: boolean;
    metadataChanged: boolean;
    isNewArtist: boolean;
    trigger: number;
    priority: number;
    handledInline?: boolean;
}

// Raised when a disk scan completes.
export interface ArtistScannedEventPayload {
    commandId?: number;
    workerId?: string;
    artistId: string;
    artistName: string;
    workflow?: ArtistWorkflow;
    monitoringCycle?: MonitoringPassWorkflowValue;
    skipCuration: boolean;
    skipMetadataBackfill: boolean;
    trigger: number;
    priority: number;
    handledInline?: boolean;
}

export interface ArtistCuratedEventPayload {
    commandId?: number;
    workerId?: string;
    artistId: string;
    artistName: string;
    workflow?: ArtistWorkflow;
    monitoringCycle?: MonitoringPassWorkflowValue;
    trigger: number;
    priority: number;
    handledInline?: boolean;
}

export interface ImportArtistsProgressEventPayload {
    commandId: number;
    /** The FollowedArtistsImportEvent.type (status | total | artist-added | …). */
    event: string;
    data: Record<string, unknown>;
}

export interface ProviderAuthChangedEventPayload {
    provider: string;
    status: "ok" | "needs_reauth" | "unknown";
    banner: string | null;
    queueMessage: string | null;
    held: number;
    href: string | null;
    settingsLabel: string | null;
}

export interface FileChangeEventPayload {
    libraryFileId?: number | null;
    artistId?: string | number | null;
    albumId?: string | number | null;
    mediaId?: string | number | null;
    fileType?: string | null;
    filePath?: string | null;
    previousPath?: string | null;
    previousFilePath?: string | null;
    previousQuality?: string | null;
    replacementPath?: string | null;
    libraryRoot?: string | null;
    quality?: string | null;
    missing?: boolean;
    reason?: string | null;
    timestamp?: string | null;
}

export interface LibraryUpdatedEventPayload {
    reason: string;
    artistIds?: string[];
    releaseGroupMbids?: string[];
    libraryIds?: number[];
}

export interface AppEventPayloadMap {
    [AppEvent.COMMAND_ADDED]: CommandEventPayload;
    [AppEvent.COMMAND_UPDATED]: CommandEventPayload;
    [AppEvent.COMMAND_DELETED]: CommandEventPayload;
    [AppEvent.QUEUE_CLEARED]: undefined;
    [AppEvent.HISTORY_ADDED]: Record<string, unknown>;
    [AppEvent.ARTIST_METADATA_READY]: ArtistMetadataReadyEventPayload;
    [AppEvent.ARTIST_REFRESH_COMPLETE]: ArtistRefreshCompleteEventPayload;
    [AppEvent.ARTIST_SCANNED]: ArtistScannedEventPayload;
    [AppEvent.ARTIST_CURATED]: ArtistCuratedEventPayload;
    [AppEvent.CONFIG_UPDATED]: Record<string, unknown>;
    [AppEvent.LIBRARY_UPDATED]: LibraryUpdatedEventPayload;
    [AppEvent.FILE_ADDED]: FileChangeEventPayload;
    [AppEvent.FILE_DELETED]: FileChangeEventPayload;
    [AppEvent.FILE_UPGRADED]: FileChangeEventPayload;
    [AppEvent.IMPORT_ARTISTS_PROGRESS]: ImportArtistsProgressEventPayload;
    [AppEvent.PROVIDER_AUTH_CHANGED]: ProviderAuthChangedEventPayload;
}

class TypedAppEventEmitter extends EventEmitter {
    emit<K extends AppEvent>(event: K, payload?: AppEventPayloadMap[K]): boolean;
    emit(event: string | symbol, payload?: unknown): boolean {
        // When emitted from a command worker thread, forward to the main thread so
        // the SSE stream and main-thread listeners (curation/download) see it.
        // The bridge is a no-op on the main thread. Only string event names are
        // bridgeable (all AppEvent values are strings); symbol events stay local.
        if (typeof event === 'string') {
            forwardEventToMain(event, payload);
        }
        return super.emit(event, payload);
    }

    on<K extends AppEvent>(event: K, listener: (payload: AppEventPayloadMap[K]) => void): this;
    on(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.on(event, listener);
    }

    once<K extends AppEvent>(event: K, listener: (payload: AppEventPayloadMap[K]) => void): this;
    once(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.once(event, listener);
    }

    off<K extends AppEvent>(event: K, listener: (payload: AppEventPayloadMap[K]) => void): this;
    off(event: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.off(event, listener);
    }
}

export const appEvents = new TypedAppEventEmitter();
appEvents.setMaxListeners(50);

export function emitFileAdded(payload: FileChangeEventPayload) {
    appEvents.emit(AppEvent.FILE_ADDED, payload);
}

export function emitFileDeleted(payload: FileChangeEventPayload) {
    appEvents.emit(AppEvent.FILE_DELETED, payload);
}

export function emitFileUpgraded(payload: FileChangeEventPayload) {
    appEvents.emit(AppEvent.FILE_UPGRADED, payload);
}

export function emitLibraryUpdated(payload: LibraryUpdatedEventPayload) {
    appEvents.emit(AppEvent.LIBRARY_UPDATED, payload);
}
