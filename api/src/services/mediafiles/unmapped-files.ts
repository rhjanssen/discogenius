import fs from "fs";
import path from "path";
import levenshtein from "fast-levenshtein";
import * as mm from "music-metadata";
import { getConfigSection } from "../config/config.js";
import { getUnmappedMediaMetrics } from "../music/library-media-metrics.js";
import { DAMAGED_FILE_REASON } from "./audio-damage.js";
import { readFileNames, readFolderIdentity } from "./loose-file-labels.js";
import { mapReleaseTracks, type LocalTrackInfo, type MbTrack } from "./lidarr-distance.js";
import { NO_CATALOG_RELEASE_REASON, ROOT_REVIEW_REASON, titleFromFileName } from "./library-scan-root-review.js";
import { unicodeSpellings } from "./path-utils.js";
import { ensureAlbumInCatalog } from "../metadata/album-hydration.js";
import { isReleaseStatusIncluded } from "../metadata/musicbrainz-release-group-filter.js";

/** A JSON array of strings or objects (name/format fields), or a plain string. */
function jsonStrings(raw: string | null, fields: string[] = []): string[] {
    if (!raw) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return [raw]; }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.flatMap((item) => {
        if (typeof item === "string") return [item];
        if (item && typeof item === "object") {
            for (const field of fields) {
                const value = (item as Record<string, unknown>)[field];
                if (typeof value === "string" && value) return [value];
            }
        }
        return [];
    });
}

/** Medium formats; a medium without a format counts as "Unknown" (Lidarr media_format). */
function mediaFormats(raw: string | null): string[] {
    let parsed: unknown;
    try { parsed = JSON.parse(raw ?? "[]"); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    return parsed.map((m) => {
        const f = m && typeof m === "object" ? ((m as Record<string, unknown>).format ?? (m as Record<string, unknown>).Format) : null;
        return typeof f === "string" && f.trim() ? f : "Unknown";
    });
}

function yearOf(date: string | null): number | null {
    const match = date ? /^(\d{4})/.exec(date) : null;
    return match ? Number(match[1]) : null;
}
import { db, withSqliteWriteGate } from "../../database.js";
import { RequestValidationError } from "../../utils/request-validation.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import {
    describeFolder,
    fillMissingTags,
    isAutoImportStatusAllowed,
    mapFilesToTracks,
    parseFolderMbid,
    planFolderAutoImport,
    readTag,
    stripFolderMbidSuffix,
    titleDistance,
    type AutoImportCandidateRelease,
    type AutoImportFile,
    type CandidateQuery,
    type FingerprintEvidence,
    type FolderDescription,
    type FolderAutoImportPlan,
} from "./folder-auto-import-plan.js";
import { UnmappedFileRepository, type UnmappedFile } from "./unmapped-file-repository.js";
import {
    identifyAudioFileByAcoustId,
    verifyAudioFileRecording,
    type AcoustIdIdentificationResult,
} from "./acoustid-identification-service.js";
import { isAcoustIdConfigured } from "./fingerprint.js";
import { removeLibraryFile } from "./recycle-bin.js";

const unmappedFileRepository = new UnmappedFileRepository(db);

/** Release groups the online lookup may add per folder, and how close their title must be. */
const ONLINE_LOOKUP_MAX_GROUPS = 5;
const ONLINE_LOOKUP_MAX_ARTISTS = 3;
const TRACK_TITLE_EVIDENCE_MIN = 3;
const TRACK_TITLE_EVIDENCE_SHARE = 0.8;
const TRACK_TITLE_DISTANCE = 0.2;
const ONLINE_LOOKUP_ARTIST_DISTANCE = 0.1;
const ONLINE_LOOKUP_TITLE_DISTANCE = 0.25;
const SUGGEST_MAX_EDITIONS = 60;
const SUGGEST_MAX_RESULTS = 10;
const SUGGEST_HIGH_SCORE = 85;
const SUGGEST_MEDIUM_SCORE = 60;
const SUGGEST_RUNNER_UP_MEDIUM_SCORE = 70;
const SUGGEST_HIGH_MARGIN = 8;

export interface UnmappedSuggestTrackMatch {
    fileId: number;
    trackId: number;
    trackTitle: string;
    score: number;
}

export interface UnmappedSuggestCandidate {
    albumId: number;
    albumMbid: string | null;
    editionId: number;
    editionMbid: string | null;
    artistName: string;
    albumTitle: string;
    releaseDate: string | null;
    score: number;
    confidence: "high" | "medium" | "low";
    matchedTracks: UnmappedSuggestTrackMatch[];
    reason: string;
}

export interface UnmappedSuggestGroup {
    groupKey: string;
    fileIds: number[];
    inferredArtist: string | null;
    inferredAlbum: string | null;
    suggestions: UnmappedSuggestCandidate[];
}

export interface UnmappedSuggestResponse {
    groups: UnmappedSuggestGroup[];
}

interface SuggestPreparedFile {
    file: UnmappedFile;
    dir: string;
    artist: string | null;
    artistMbid: string | null;
    album: string | null;
    albumMbid: string | null;
    releaseMbid: string | null;
    recordingMbid: string | null;
    title: string | null;
    trackNumber: number | null;
    discNumber: number | null;
    durationSeconds: number | null;
    damaged: boolean;
}

interface SuggestEditionRow {
    editionId: number;
    editionMbid: string | null;
    editionTitle: string;
    releaseDate: string | null;
    status: string | null;
    artistMbid: string | null;
    artistName: string;
    albumId: number;
    albumMbid: string | null;
    albumTitle: string;
    firstReleaseDate: string | null;
    primaryType: string | null;
    secondaryTypes: string | null;
    monitored: number;
    tracks: Array<MbTrack & { releaseMbid: string | null }>;
}

type AutoImportAction =
    | { type: "review"; reason: string }
    | { type: "add-missing-release"; album: string }
    | { type: "monitor"; libraryId: number; editionId: number; selectionMode: "auto"; locked: false }
    | { type: "import"; unmappedFileId: number; trackId: number; effects: Array<"rename" | "retag" | "cover" | "register"> };

type AutoImportFolderReport = {
    folder: string;
    fileIds: number[];
    decision: "import" | "review";
    reason?: string;
    needsEvidence?: "online" | "fingerprint";
    editionId?: number;
    libraryId?: number;
    mappings?: Array<{ unmappedFileId: number; trackId: number }>;
    queued?: number;
    /** True when this call did not move, rename, tag, or delete any library file. */
    filesUntouched: boolean;
    actions: AutoImportAction[];
};

export type PlanningIdentity = {
    tags: Record<string, string>;
    /** Seconds from the file itself. Null when the container does not say. */
    durationSeconds: number | null;
};

export class UnmappedFilesService {
    constructor(
        private readonly repository: UnmappedFileRepository = unmappedFileRepository,
        private readonly identifyByAcoustId = identifyAudioFileByAcoustId,
        private readonly readTags: (filePath: string) => Promise<PlanningIdentity> = readIdentityTags,
    ) { }

    listFiles(limit?: number, offset?: number): { items: UnmappedFile[]; total: number } {
        return {
            items: this.repository.findAll(limit, offset).map(withDerivedDisplayFields),
            total: this.repository.count(),
        };
    }

    getFile(id: number): UnmappedFile | undefined {
        return this.repository.findById(id);
    }

    setIgnored(id: number, ignored: boolean): void {
        this.repository.setIgnored(id, ignored);
    }

    setIgnoredBulk(ids: number[], ignored: boolean): number {
        const files = this.repository.findByIds(ids);
        const validIds = files.map((file) => file.id);
        this.repository.setIgnoredByIds(validIds, ignored);
        return validIds.length;
    }

    private assertDeletableUnmappedFile(filePath: string): void {
        const normalized = String(filePath || "").replace(/\\/g, "/");
        const trackOccupant = db.prepare(`
            SELECT id, file_path FROM TrackFiles
            WHERE LOWER(REPLACE(file_path, '\\', '/')) = LOWER(?)
            LIMIT 1
        `).get(normalized) as { id: number; file_path: string } | undefined;

        if (trackOccupant) {
            throw new RequestValidationError(
                `Refusing to delete unmapped file: path matches linked track file #${trackOccupant.id} (${trackOccupant.file_path})`
            );
        }

        const extraOccupant = db.prepare(`
            SELECT id, file_path FROM ExtraFiles
            WHERE LOWER(REPLACE(file_path, '\\', '/')) = LOWER(?)
            LIMIT 1
        `).get(normalized) as { id: number; file_path: string } | undefined;

        if (extraOccupant) {
            throw new RequestValidationError(
                `Refusing to delete unmapped file: path matches linked extra file #${extraOccupant.id} (${extraOccupant.file_path})`
            );
        }
    }

    /** Every unmapped file, including spatial audio. Nothing is held back. */
    previewDeletion(limit = 100, offset = 0): {
        total: number;
        limit: number;
        offset: number;
        files: Array<{ id: number; filePath: string; reason: string | null; extension: string; libraryRoot: string }>;
    } {
        const boundedLimit = Math.max(1, Math.min(200, limit));
        const boundedOffset = Math.max(0, offset);
        const total = Number((db.prepare("SELECT COUNT(*) AS count FROM UnmappedFiles").get() as { count: number }).count);
        const files = db.prepare(`
            SELECT id, file_path AS filePath, reason, extension, library_root AS libraryRoot
            FROM UnmappedFiles
            ORDER BY file_path
            LIMIT ? OFFSET ?
        `).all(boundedLimit, boundedOffset) as Array<{ id: number; filePath: string; reason: string | null; extension: string; libraryRoot: string }>;
        return { total, limit: boundedLimit, offset: boundedOffset, files };
    }

    listDeletionIds(): number[] {
        return (db.prepare("SELECT id FROM UnmappedFiles ORDER BY id").all() as Array<{ id: number }>).map((row) => row.id);
    }

    deleteFile(id: number): void {
        const file = this.repository.findById(id);
        if (!file) {
            throw new Error("File not found in tracking DB");
        }

        this.assertDeletableUnmappedFile(file.file_path);

        if (fs.existsSync(file.file_path)) {
            removeLibraryFile(file.file_path);
        }
        this.repository.delete(id);
    }

    deleteFiles(ids: number[]): number {
        const files = this.repository.findByIds(ids);
        for (const file of files) {
            this.assertDeletableUnmappedFile(file.file_path);
        }

        for (const file of files) {
            if (fs.existsSync(file.file_path)) {
                removeLibraryFile(file.file_path);
            }
        }
        this.repository.deleteByIds(files.map((file) => file.id));
        return files.length;
    }

    listManualImportLibraries(): Array<{
        id: number;
        name: string;
        rootPath: string;
        qualityProfile: string;
    }> {
        return db.prepare(`
            SELECT
                library.id,
                library.name,
                library.root_path AS rootPath,
                profile.name AS qualityProfile
            FROM Libraries library
            JOIN quality_profiles profile ON profile.id = library.quality_profile_id
            WHERE library.enabled = 1
            ORDER BY library.id
        `).all() as Array<{
            id: number;
            name: string;
            rootPath: string;
            qualityProfile: string;
        }>;
    }

    getCanonicalImportRelease(identity: string): {
        id: number;
        mbid: string;
        releaseGroupId: number;
        releaseGroupMbid: string;
        title: string;
        disambiguation: string | null;
        date: string | null;
        country: string | null;
        mediumFormat: string | null;
        mediumCount: number | null;
        trackCount: number;
        tracks: Array<{
            id: number;
            mbid: string;
            recordingId: number;
            recordingMbid: string;
            mediumPosition: number;
            position: number;
            number: string | null;
            title: string;
            durationMs: number | null;
        }>;
    } | null {
        const numericId = Number(identity);
        const release = db.prepare(`
            SELECT
                release.id,
                release.mbid,
                release.release_group_id AS releaseGroupId,
                release_group.mbid AS releaseGroupMbid,
                release.title,
                release.disambiguation,
                release.date,
                release.country,
                release.media_count AS mediumCount,
                COALESCE(release.track_count, (
                    SELECT COUNT(*) FROM Tracks WHERE album_edition_id = release.id
                )) AS trackCount,
                (
                    SELECT GROUP_CONCAT(DISTINCT COALESCE(
                        json_extract(medium.value, '$.Format'),
                        json_extract(medium.value, '$.format')
                    ))
                    FROM json_each(release.media) medium
                ) AS mediumFormat
            FROM AlbumEditions release
            JOIN Albums release_group ON release_group.id = release.release_group_id
            WHERE release.mbid = ? OR release.id = ?
            LIMIT 1
        `).get(identity, Number.isInteger(numericId) ? numericId : -1) as {
            id: number;
            mbid: string;
            releaseGroupId: number;
            releaseGroupMbid: string;
            title: string;
            disambiguation: string | null;
            date: string | null;
            country: string | null;
            mediumFormat: string | null;
            mediumCount: number | null;
            trackCount: number;
        } | undefined;
        if (!release) return null;
        const tracks = db.prepare(`
            SELECT
                track.id,
                track.mbid,
                track.recording_id AS recordingId,
                recording.mbid AS recordingMbid,
                track.medium_position AS mediumPosition,
                track.position,
                track.number,
                track.title,
                COALESCE(track.length_ms, recording.length_ms) AS durationMs
            FROM Tracks track
            JOIN Recordings recording ON recording.id = track.recording_id
            WHERE track.album_edition_id = ?
              AND recording.is_video = 0
            ORDER BY track.medium_position, track.position, track.id
        `).all(release.id) as Array<{
            id: number;
            mbid: string;
            recordingId: number;
            recordingMbid: string;
            mediumPosition: number;
            position: number;
            number: string | null;
            title: string;
            durationMs: number | null;
        }>;
        return { ...release, tracks };
    }

    /** Which track of the chosen edition each file is, by the same rules as the library scan. */
    async mapFilesToEdition(fileIds: number[], editionIdentity: string): Promise<Record<number, number>> {
        const release = this.getCanonicalImportRelease(editionIdentity);
        if (!release) throw new RequestValidationError("That edition is not in the catalog");
        const mapped: Record<number, number> = {};
        const files = this.repository.findByIds(fileIds);
        const libraries = this.listManualImportLibraries();
        const described = await this.describeFiles(files, libraries);
        completeFromNames(files, described, libraries);
        for (const { unmappedFileId, trackId } of mapFilesToTracks(described, release.tracks)) {
            mapped[unmappedFileId] = trackId;
        }
        return mapped;
    }

    async suggestForFileIds(fileIds: number[], options?: { folder?: string }): Promise<UnmappedSuggestResponse> {
        const uniqueIds = [...new Set(fileIds)];
        const files = this.repository.findByIds(uniqueIds);
        if (files.length === 0) return { groups: [] };

        const libraries = this.listManualImportLibraries().map((library) => ({ id: library.id, rootPath: library.rootPath }));
        const fallbackLibraryId = libraries[0]?.id ?? -1;
        const folderHint = options?.folder?.trim() || null;

        const prepared: SuggestPreparedFile[] = [];
        const byDir = new Map<string, UnmappedFile[]>();
        for (const file of files) {
            const dir = normalizeDir(path.dirname(file.file_path));
            const list = byDir.get(dir) ?? [];
            list.push(file);
            byDir.set(dir, list);
        }
        const fileFactsById = new Map<number, { title: string; track: number | null; disc: number | null }>();
        for (const dirFiles of byDir.values()) {
            const facts = readFileNames(dirFiles.map((file) => file.filename));
            dirFiles.forEach((file, index) => fileFactsById.set(file.id, facts[index]));
        }

        for (const file of files) {
            const identity = await this.readTags(file.file_path);
            const dir = normalizeDir(path.dirname(file.file_path));
            const rootPath = libraryRootPathFor(file.file_path, libraries);
            const folderIdentity = rootPath
                ? readFolderIdentity(path.dirname(file.file_path), rootPath)
                : folderHint && path.isAbsolute(folderHint) && dir.startsWith(normalizeDir(folderHint))
                    ? readFolderIdentity(path.dirname(file.file_path), folderHint)
                    : { artist: null, album: null, year: null, disc: null };
            const hintIdentity = folderHint && !folderIdentity.artist && !folderIdentity.album
                ? readHintFolderIdentity(folderHint)
                : { artist: null, album: null };
            const fileNameFacts = fileFactsById.get(file.id) ?? { title: "", track: null, disc: null };

            const tagArtist = readTag(identity.tags, "albumartist", "album artist", "artist");
            const tagAlbum = readTag(identity.tags, "album");
            const tagTitle = readTag(identity.tags, "title");
            const tagTrack = readTag(identity.tags, "track", "tracknumber");
            const tagDisc = readTag(identity.tags, "disc", "discnumber", "disk");
            const storedDuration = file.duration != null && file.duration > 0 ? file.duration : null;
            const knownArtist = stripFolderMbidSuffix(tagArtist || file.detected_artist || folderIdentity.artist || hintIdentity.artist);
            const folderAlbumClean = stripFolderMbidSuffix(folderIdentity.album);
            const folderAlbumIsArtist = Boolean(
                !folderIdentity.artist
                && folderAlbumClean
                && knownArtist
                && (folderAlbumClean.toLowerCase() === knownArtist.toLowerCase()
                    || picardSimilarity(folderAlbumClean, knownArtist) >= 0.75),
            );
            const inferredAlbumValue = stripFolderMbidSuffix(
                tagAlbum || file.detected_album || (folderAlbumIsArtist ? null : folderAlbumClean) || hintIdentity.album,
            );

            prepared.push({
                file: withDerivedDisplayFields(file),
                dir,
                artist: knownArtist,
                artistMbid: (readTag(identity.tags, "musicbrainz_albumartistid", "MusicBrainz Album Artist Id")
                    ?? parseFolderMbid(path.basename(path.dirname(file.file_path))))?.toLowerCase() ?? null,
                album: inferredAlbumValue,
                albumMbid: readTag(identity.tags, "musicbrainz_releasegroupid", "MusicBrainz Release Group Id")?.toLowerCase() ?? null,
                releaseMbid: (readTag(identity.tags, "musicbrainz_albumid", "MusicBrainz Album Id")
                    ?? parseFolderMbid(path.basename(path.dirname(file.file_path))))?.toLowerCase() ?? null,
                recordingMbid: readTag(identity.tags, "musicbrainz_trackid", "MusicBrainz Track Id")?.toLowerCase() ?? null,
                title: (tagTitle || file.detected_track || fileNameFacts.title || titleFromFileName(file.file_path))?.trim() || null,
                trackNumber: parseLeadingPositiveInt(tagTrack) ?? fileNameFacts.track,
                discNumber: parseLeadingPositiveInt(tagDisc) ?? folderIdentity.disc ?? fileNameFacts.disc,
                durationSeconds: identity.durationSeconds ?? storedDuration,
                damaged: file.reason === DAMAGED_FILE_REASON
                    || file.file_size === 0
                    || (file.duration != null && file.duration <= 0),
            });
        }

        const groups: UnmappedSuggestGroup[] = [];
        for (const grouped of groupTracksForSuggestion(prepared)) {
            const inferredArtist = mostCommonString(grouped.items.map((item) => item.artist));
            const inferredAlbum = mostCommonString(grouped.items.map((item) => item.album));
            const activeItems = grouped.items.filter((item) => !item.damaged);
            if (activeItems.length === 0) {
                groups.push({
                    groupKey: grouped.groupKey,
                    fileIds: grouped.items.map((item) => item.file.id),
                    inferredArtist,
                    inferredAlbum,
                    suggestions: [],
                });
                continue;
            }
            const groupRoot = libraryRootPathFor(activeItems[0].file.file_path, libraries);
            const libraryId = libraries.find((library) => groupRoot && normalizeDir(library.rootPath) === normalizeDir(groupRoot))?.id
                ?? fallbackLibraryId;
            const editions = this.findSuggestionEditions(activeItems, inferredArtist, inferredAlbum, libraryId);
            const suggestions = rankSuggestionEditions(activeItems, editions, inferredArtist, inferredAlbum);
            groups.push({
                groupKey: grouped.groupKey,
                fileIds: grouped.items.map((item) => item.file.id),
                inferredArtist,
                inferredAlbum,
                suggestions,
            });
        }
        return { groups };
    }

    private findSuggestionEditions(
        items: SuggestPreparedFile[],
        inferredArtist: string | null,
        inferredAlbum: string | null,
        libraryId: number,
    ): SuggestEditionRow[] {
        const editionIds = new Set<number>();
        const addId = (id: number) => {
            if (editionIds.size < SUGGEST_MAX_EDITIONS && Number.isInteger(id) && id > 0) editionIds.add(id);
        };

        const releaseMbids = [...new Set(items.map((item) => item.releaseMbid).filter((v): v is string => Boolean(v)))];
        if (releaseMbids.length > 0) {
            const byMbid = db.prepare("SELECT id FROM AlbumEditions WHERE lower(mbid) = lower(?) LIMIT 1");
            for (const mbid of releaseMbids) {
                const row = byMbid.get(mbid) as { id: number } | undefined;
                if (row) addId(row.id);
            }
        }

        const artistMbids = new Set<string>(
            items.map((item) => item.artistMbid).filter((v): v is string => Boolean(v)),
        );
        if (artistMbids.size === 0 && inferredArtist) {
            const rows = db.prepare("SELECT mbid FROM ArtistMetadata WHERE name = ? COLLATE NOCASE LIMIT 5")
                .all(inferredArtist) as Array<{ mbid: string }>;
            for (const row of rows) artistMbids.add(row.mbid);
        }

        if (inferredAlbum && artistMbids.size > 0) {
            const byArtist = db.prepare(`
                SELECT edition.id, edition.title AS editionTitle, album.title AS albumTitle
                FROM AlbumEditions edition
                JOIN Albums album ON album.id = edition.release_group_id
                WHERE edition.artist_mbid = ? AND edition.mbid IS NOT NULL
                ORDER BY edition.id
            `);
            for (const artistMbid of artistMbids) {
                const rows = byArtist.all(artistMbid) as Array<{ id: number; editionTitle: string; albumTitle: string }>;
                for (const row of rows) {
                    const sim = Math.max(
                        picardSimilarity(inferredAlbum, row.editionTitle),
                        picardSimilarity(inferredAlbum, row.albumTitle),
                    );
                    const dist = Math.min(
                        titleDistance(inferredAlbum, row.editionTitle),
                        titleDistance(inferredAlbum, row.albumTitle),
                    );
                    if (sim >= 0.55 || dist <= 0.4) addId(row.id);
                }
            }
        }

        const uniqueTitles = [...new Set(items.map((item) => item.title).filter((v): v is string => Boolean(v)))].slice(0, 12);

        const recordingMbids = [...new Set(items.map((item) => item.recordingMbid).filter((v): v is string => Boolean(v)))].slice(0, 12);
        if (recordingMbids.length > 0) {
            const byRecMbid = db.prepare("SELECT DISTINCT album_edition_id AS id FROM Tracks WHERE recording_mbid = ? LIMIT 30");
            for (const recMbid of recordingMbids) {
                for (const row of byRecMbid.all(recMbid) as Array<{ id: number }>) addId(row.id);
            }
        }

        if (uniqueTitles.length > 0 && artistMbids.size > 0) {
            const byRecTitle = db.prepare(`
                SELECT DISTINCT t.album_edition_id AS id
                FROM Recordings r
                JOIN Tracks t ON t.recording_id = r.id
                WHERE r.artist_mbid = ? AND r.is_video = 0 AND r.title = ? COLLATE NOCASE
                LIMIT 30
            `);
            const byTrackTitle = db.prepare(`
                SELECT DISTINCT t.album_edition_id AS id
                FROM Tracks t
                JOIN AlbumEditions ae ON ae.id = t.album_edition_id
                WHERE ae.artist_mbid = ? AND t.title = ?
                LIMIT 30
            `);
            for (const artistMbid of artistMbids) {
                for (const title of uniqueTitles) {
                    for (const row of byRecTitle.all(artistMbid, title) as Array<{ id: number }>) addId(row.id);
                    for (const row of byTrackTitle.all(artistMbid, title) as Array<{ id: number }>) addId(row.id);
                }
            }

            if (editionIds.size < 10) {
                const artistRecordings = db.prepare(`
                    SELECT id, title FROM Recordings
                    WHERE artist_mbid = ? AND is_video = 0
                    LIMIT 500
                `);
                const byRecordingId = db.prepare("SELECT DISTINCT album_edition_id AS id FROM Tracks WHERE recording_id = ? LIMIT 30");
                for (const artistMbid of artistMbids) {
                    const recordings = artistRecordings.all(artistMbid) as Array<{ id: number; title: string }>;
                    const matched = recordings
                        .map((rec) => ({
                            id: rec.id,
                            sim: Math.max(...uniqueTitles.map((title) => Math.max(
                                picardSimilarity(title, rec.title),
                                picardSimilarity(stripBracketQualifiers(title), stripBracketQualifiers(rec.title)),
                            ))),
                        }))
                        .filter((entry) => entry.sim >= 0.68)
                        .sort((a, b) => b.sim - a.sim)
                        .slice(0, 15);
                    for (const entry of matched) {
                        for (const row of byRecordingId.all(entry.id) as Array<{ id: number }>) addId(row.id);
                    }
                }
            }
        }

        if (uniqueTitles.length > 0 && (artistMbids.size === 0 || editionIds.size < 10)) {
            const byExactTrackTitle = db.prepare(`
                SELECT DISTINCT t.album_edition_id AS id
                FROM Tracks t
                JOIN Recordings r ON r.id = t.recording_id
                WHERE t.title = ? AND r.is_video = 0
                LIMIT 40
            `);
            for (const title of uniqueTitles) {
                for (const variant of titleLookupVariants(title)) {
                    for (const row of byExactTrackTitle.all(variant) as Array<{ id: number }>) addId(row.id);
                }
            }
        }

        if (editionIds.size === 0) return [];
        const ids = [...editionIds];
        const placeholders = ids.map(() => "?").join(",");
        const editions = db.prepare(`
            SELECT
                edition.id AS editionId,
                edition.mbid AS editionMbid,
                edition.title AS editionTitle,
                edition.date AS releaseDate,
                edition.status AS status,
                edition.artist_mbid AS artistMbid,
                COALESCE(artist.name, '') AS artistName,
                album.id AS albumId,
                album.mbid AS albumMbid,
                album.title AS albumTitle,
                album.first_release_date AS firstReleaseDate,
                album.primary_type AS primaryType,
                album.secondary_types AS secondaryTypes,
                EXISTS(SELECT 1 FROM LibraryEditions le WHERE le.edition_id = edition.id AND le.library_id = ?) AS monitored
            FROM AlbumEditions edition
            JOIN Albums album ON album.id = edition.release_group_id
            LEFT JOIN ArtistMetadata artist ON artist.mbid = edition.artist_mbid
            WHERE edition.id IN (${placeholders})
            ORDER BY edition.id
        `).all(libraryId, ...ids) as Array<Omit<SuggestEditionRow, "tracks">>;

        const tracks = db.prepare(`
            SELECT
                track.id,
                track.album_edition_id AS editionId,
                track.title,
                track.position,
                track.medium_position AS mediumPosition,
                COALESCE(track.length_ms, recording.length_ms) AS durationMs,
                recording.mbid AS recordingMbid,
                track.release_mbid AS releaseMbid
            FROM Tracks track
            JOIN Recordings recording ON recording.id = track.recording_id
            WHERE track.album_edition_id IN (${placeholders})
              AND recording.is_video = 0
            ORDER BY track.album_edition_id, track.medium_position, track.position, track.id
        `).all(...ids) as Array<MbTrack & { editionId: number; releaseMbid: string | null }>;

        const tracksByEdition = new Map<number, Array<MbTrack & { releaseMbid: string | null }>>();
        for (const track of tracks) {
            const list = tracksByEdition.get(track.editionId) ?? [];
            list.push({
                id: track.id,
                title: track.title,
                position: track.position,
                mediumPosition: track.mediumPosition,
                durationMs: track.durationMs,
                recordingMbid: track.recordingMbid,
                releaseMbid: track.releaseMbid,
            });
            tracksByEdition.set(track.editionId, list);
        }

        return editions
            .map((edition) => ({ ...edition, tracks: tracksByEdition.get(edition.editionId) ?? [] }))
            .filter((edition) => edition.tracks.length > 0);
    }

    private async describeFiles(files: UnmappedFile[], libraries: Array<{ rootPath: string }>): Promise<AutoImportFile[]> {
        const described: AutoImportFile[] = [];
        for (const file of files) {
            const identity = await this.readTags(file.file_path);
            const storedDuration = file.duration != null && file.duration > 0 ? file.duration : null;
            described.push({
                id: file.id,
                // UnmappedFiles.library_root holds the root kind ("music"), not a path; resolve the owning library by path.
                libraryRoot: libraryRootPathFor(file.file_path, libraries) ?? file.library_root,
                ignored: file.ignored,
                // An unknown container length is missing evidence. Fall back to a stored length, never to zero.
                durationSeconds: identity.durationSeconds ?? storedDuration,
                tags: identity.tags,
            });
        }
        return described;
    }

    /**
     * Group the given unmapped files by folder and decide each folder.
     * `dryRun` reports the planned monitor, rename, retag, and cover actions
     * and does not queue work, write catalog rows, or touch files.
     */
    async autoImportByIds(ids: number[], options: { dryRun: boolean }): Promise<{
        dryRun: boolean;
        folders: AutoImportFolderReport[];
    }> {
        const seenFolders = new Set<string>();
        const folders: AutoImportFolderReport[] = [];
        for (const id of ids) {
            const file = this.getFile(id);
            if (!file) continue;
            const folder = path.dirname(file.file_path);
            if (seenFolders.has(folder)) continue;
            seenFolders.add(folder);
            const planned = await this.planAutoImportForFolder(file, { writeCatalog: !options.dryRun });
            const queued = options.dryRun ? undefined : await this.autoImportFolderGroup(file, planned);
            folders.push(this.describeAutoImport(folder, planned, { dryRun: options.dryRun, queued }));
        }
        return { dryRun: options.dryRun, folders };
    }

    /**
     * Evaluate the non-ignored unmapped files a scan just found, and those whose
     * file size/mtime changed or whose artist catalog was updated since.
     * Matching folders queue ImportUnmappedFiles (rename + retag); non-matching
     * folders update their reason, file_size, file_mtime_ms, and updated_at.
     */
    async recheckExistingUnmappedFiles(options?: {
        artistIds?: readonly string[];
        /** Look artists that are not in the catalog up on MusicBrainz (Lidarr AddNewArtists). */
        addNewArtists?: boolean;
    }): Promise<{ checkedFolders: number; skippedFolders: number; queuedFiles: number; updatedFolders: number }> {
        const allRows = this.repository.findAll().filter((row) => !row.ignored);
        const artistFilter = options?.artistIds?.length
            ? new Set(options.artistIds.map((id) => String(id).trim()).filter(Boolean))
            : null;
        let allowedArtistNames: Set<string> | null = null;
        if (artistFilter && artistFilter.size > 0) {
            allowedArtistNames = new Set<string>();
            for (const id of artistFilter) {
                const row = db.prepare("SELECT name FROM ArtistMetadata WHERE id = ? OR mbid = ? LIMIT 1").get(id, id) as { name?: string } | undefined;
                if (row?.name) allowedArtistNames.add(row.name.toLowerCase());
            }
        }

        const byFolder = new Map<string, UnmappedFile[]>();
        for (const row of allRows) {
            const folder = path.dirname(row.file_path);
            const list = byFolder.get(folder) ?? [];
            list.push(row);
            byFolder.set(folder, list);
        }

        let checkedFolders = 0;
        let skippedFolders = 0;
        let queuedFiles = 0;
        let updatedFolders = 0;

        for (const files of byFolder.values()) {
            const anchor = files[0];
            if (!anchor) continue;
            if (allowedArtistNames && allowedArtistNames.size > 0) {
                const folderArtist = String(anchor.detected_artist || "").trim().toLowerCase();
                if (!folderArtist || !allowedArtistNames.has(folderArtist)) continue;
            }

            let needsRecheck = false;
            const statsById = new Map<number, fs.Stats>();
            const missingDisplayFields: UnmappedFile[] = [];
            for (const file of files) {
                let stats: fs.Stats;
                try {
                    stats = fs.statSync(file.file_path);
                } catch {
                    continue;
                }
                statsById.set(file.id, stats);
                if (!file.detected_track?.trim() || (!file.audio_quality?.trim() && Boolean(file.codec?.trim()))) {
                    missingDisplayFields.push(file);
                }
                if (SCAN_REASONS.has(file.reason ?? "") || !isUnmappedFileCheckCurrent({
                    fileSize: file.file_size,
                    fileMtimeMs: file.file_mtime_ms ?? null,
                    updatedAt: file.updated_at ?? null,
                    statsSize: stats.size,
                    statsMtimeMs: stats.mtimeMs,
                    artistName: file.detected_artist,
                })) {
                    needsRecheck = true;
                }
            }

            if (statsById.size === 0) continue;
            if (!needsRecheck && missingDisplayFields.length > 0) {
                await withSqliteWriteGate(() => {
                    const patch = db.prepare(`
                        UPDATE UnmappedFiles
                        SET detected_track = COALESCE(NULLIF(TRIM(detected_track), ''), ?),
                            audio_quality = COALESCE(NULLIF(TRIM(audio_quality), ''), ?),
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                    `);
                    for (const file of missingDisplayFields) {
                        const derived = withDerivedDisplayFields(file);
                        patch.run(derived.detected_track, derived.audio_quality, file.id);
                    }
                }, "unmapped:backfill");
            }
            if (!needsRecheck) {
                skippedFolders++;
                continue;
            }

            checkedFolders++;
            const planned = await this.planAutoImportForFolder(anchor, { writeCatalog: true, addNewArtists: options?.addNewArtists });
            planned.plan = withoutOwnedTracks(planned.plan);
            const queued = await this.autoImportFolderGroup(anchor, planned);
            if (queued > 0) {
                queuedFiles += queued;
            } else {
                updatedFolders++;
            }
            await withSqliteWriteGate(() => {
                const stamp = db.prepare(`
                    UPDATE UnmappedFiles
                    SET file_size = ?, file_mtime_ms = ?,
                        detected_track = COALESCE(NULLIF(TRIM(detected_track), ''), ?),
                        audio_quality = COALESCE(NULLIF(TRIM(audio_quality), ''), ?),
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `);
                for (const file of planned.files) {
                    const stats = statsById.get(file.id);
                    if (!stats) continue;
                    const derived = withDerivedDisplayFields(file);
                    stamp.run(stats.size, stats.mtimeMs, derived.detected_track, derived.audio_quality, file.id);
                }
            }, "unmapped:write");
        }

        return { checkedFolders, skippedFolders, queuedFiles, updatedFolders };
    }

    /**
     * Import one folder of unmapped files without a person when its tags prove
     * a single canonical release in the catalog and every file maps to its own
     * track (docs/PRODUCT_VISION.md ADR-2). Otherwise the folder stays in
     * Unmapped and every file gets the review reason. Returns the number of
     * files queued for import. Queuing does not delete an existing library copy;
     * the import command replaces a file only after the new one is in place.
     */
    async autoImportFolderGroup(
        anchorFile: UnmappedFile,
        planned?: { files: UnmappedFile[]; plan: FolderAutoImportPlan },
    ): Promise<number> {
        const result = planned ?? await this.planAutoImportForFolder(anchorFile);
        if (result.plan.decision !== "import") {
            const reason = `Auto-import: ${result.plan.reason}`;
            await withSqliteWriteGate(() => {
                const update = db.prepare("UPDATE UnmappedFiles SET reason = ? WHERE id = ? AND reason IS NOT ?");
                for (const file of result.files) update.run(reason, file.id, DAMAGED_FILE_REASON);
            }, "unmapped:write");
            return 0;
        }

        const plan = result.plan;
        const sortedIds = plan.mappings.map((mapping) => mapping.unmappedFileId).sort((left, right) => left - right);
        await withSqliteWriteGate(() => {
            const update = db.prepare("UPDATE UnmappedFiles SET reason = ? WHERE id = ?");
            for (const id of sortedIds) update.run(IMPORT_QUEUED_REASON, id);
            CommandQueueManager.push(
                CommandNames.ImportUnmappedFiles,
                {
                    applyStandardTags: true,
                    canonical: { libraryId: plan.libraryId, editionId: plan.editionId, mappings: plan.mappings },
                    title: "Auto-importing files",
                    description: `Auto-importing ${plan.mappings.length} file${plan.mappings.length === 1 ? "" : "s"}`,
                },
                `canonical-unmapped-import:${plan.libraryId}:${plan.editionId}:${sortedIds.join(",")}`,
            );
        }, "unmapped:write");
        return plan.mappings.length;
    }

    /** Catalog editions of the artist whose title is close to the album tag (read-only). */
    findCatalogCandidates(query: CandidateQuery): AutoImportCandidateRelease[] {
        if (!query.album) return [];
        const artistMbids = query.artistMbid
            ? [query.artistMbid]
            : (db.prepare("SELECT mbid FROM ArtistMetadata WHERE lower(name) = lower(?)").all(query.artistName ?? "") as Array<{ mbid: string }>).map((row) => row.mbid);
        const out: AutoImportCandidateRelease[] = [];
        for (const artistMbid of artistMbids) {
            const editions = db.prepare(`
                SELECT edition.id, edition.mbid, edition.title, edition.artist_mbid AS artistMbid,
                       album.title AS releaseGroupTitle,
                       (SELECT name FROM ArtistMetadata WHERE mbid = edition.artist_mbid) AS artistName,
                       album.first_release_date AS albumDate, edition.date AS releaseDate, edition.media_count AS mediaCount,
                       edition.media AS media, edition.country AS country, edition.label AS label,
                       edition.disambiguation AS disambiguation, edition.old_foreign_ids AS oldIds,
                       EXISTS(SELECT 1 FROM LibraryEditions le WHERE le.edition_id = edition.id AND le.library_id = ?) AS preferred,
                       edition.status AS status,
                       EXISTS(SELECT 1 FROM AcquisitionPlans plan WHERE plan.edition_id = edition.id AND plan.library_id = ?
                              AND plan.state = 'current' AND plan.target_track_count > 0 AND plan.coverage * 2 > plan.target_track_count) AS providerOffers
                FROM AlbumEditions edition
                JOIN Albums album ON album.id = edition.release_group_id
                WHERE edition.artist_mbid = ? AND edition.mbid IS NOT NULL
                ORDER BY edition.id
            `).all(query.libraryId, query.libraryId, artistMbid) as Array<{ id: number; mbid: string; title: string; artistMbid: string; releaseGroupTitle: string; preferred: number; status: string | null; providerOffers: number;
                artistName: string | null; albumDate: string | null; releaseDate: string | null; mediaCount: number | null; media: string | null; country: string | null; label: string | null; disambiguation: string | null; oldIds: string | null }>;
            const filtering = getConfigSection("filtering");
            for (const edition of editions) {
                if (!isAutoImportStatusAllowed(edition.status, isReleaseStatusIncluded(edition.status, filtering), Boolean(edition.providerOffers))) continue;
                if (Math.min(titleDistance(query.album, edition.title), titleDistance(query.album, edition.releaseGroupTitle)) > 0.4) continue;
                const release = this.getCanonicalImportRelease(edition.mbid);
                if (!release || release.tracks.length === 0) continue;
                out.push({
                    id: release.id, mbid: release.mbid, title: edition.title, releaseGroupTitle: edition.releaseGroupTitle,
                    artistMbid: edition.artistMbid, preferred: Boolean(edition.preferred),
                    artistName: edition.artistName ?? "", oldMbids: jsonStrings(edition.oldIds).map((id) => id.toLowerCase()),
                    albumYear: yearOf(edition.albumDate), releaseYear: yearOf(edition.releaseDate),
                    mediaCount: edition.mediaCount ?? undefined,
                    mediaFormats: mediaFormats(edition.media),
                    countries: jsonStrings(edition.country).map((c) => c.toUpperCase()),
                    labels: jsonStrings(edition.label, ["name", "Name", "label"]),
                    disambiguation: edition.disambiguation,
                    tracks: release.tracks.map((track) => ({ id: track.id, mbid: track.mbid, recordingMbid: track.recordingMbid,
                        mediumPosition: track.mediumPosition, position: track.position, title: track.title, durationMs: track.durationMs })),
                });
                if (out.length >= 60) return out;
            }
        }
        return out;
    }

    /**
     * ADR-13 step 2b: look the folder's release group up in the active catalog
     * source. An artist that is not in the catalog is only added when asked.
     */
    private async addReleaseGroupsOfFolder(folder: FolderDescription, addNewArtists: boolean): Promise<number> {
        const knownArtist = folder.artistMbid && isArtistInCatalog(folder.artistMbid) ? folder.artistMbid : artistMbidForName(folder.artistName);
        if (!knownArtist && !addNewArtists) return 0;
        const artistMbid = knownArtist ?? folder.artistMbid;
        if (artistMbid && folder.releaseGroupMbid && !isReleaseGroupInCatalog(folder.releaseGroupMbid)) {
            await ensureAlbumInCatalog(folder.releaseGroupMbid);
            if (isReleaseGroupInCatalog(folder.releaseGroupMbid)) return 1;
        }
        if (!folder.album) return 0;
        const artistMbids = artistMbid ? [artistMbid] : await findArtistMbidsOnline(folder.artistName);
        for (const mbid of artistMbids) {
            const added = await this.addMissingReleaseGroupsFromCatalogSource(mbid, folder.album);
            if (added === 0) continue;
            // An album payload names its artist by MBID only.
            if (!knownArtist) await (await import("../metadata/servarr-metadata.js")).servarrMetadata.syncArtist(mbid);
            return added;
        }
        return 0;
    }

    /**
     * Ask the active catalog source (local MusicBrainz mirror or the public
     * service) for the artist's release groups and add those whose title is
     * close to the album tag but are not in the catalog yet. Returns
     * the number added. Catalog metadata only; no library files change.
     */
    async addMissingReleaseGroupsFromCatalogSource(artistMbid: string, album: string): Promise<number> {
        try {
            const { catalogProviderRegistry } = await import("../catalog/index.js");
            const groups = await catalogProviderRegistry.getActive().getArtistReleaseGroups(artistMbid);
            const missing = groups
                .filter((group) => group.mbid && titleDistance(album, group.title) <= ONLINE_LOOKUP_TITLE_DISTANCE && !isReleaseGroupInCatalog(group.mbid))
                .sort((a, b) => titleDistance(album, a.title) - titleDistance(album, b.title))
                .slice(0, ONLINE_LOOKUP_MAX_GROUPS);
            if (missing.length === 0) return 0;
            const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
            let added = 0;
            for (const group of missing) {
                try {
                    await servarrMetadata.syncReleaseGroup(group.mbid, artistMbid);
                    added++;
                } catch (error) {
                    console.warn(`[AutoImport] Could not add release group ${group.mbid} to the catalog:`, error);
                }
            }
            return added;
        } catch (error) {
            console.warn("[AutoImport] Online MusicBrainz lookup failed:", error);
            return 0;
        }
    }

    /**
     * Planning half of autoImportFolderGroup. Never touches library files.
     * With `writeCatalog` false (a dry run) a missing release is reported and not inserted.
     */
    async planAutoImportForFolder(
        anchorFile: UnmappedFile,
        options: { writeCatalog?: boolean; addNewArtists?: boolean } = {},
    ): Promise<{ files: UnmappedFile[]; plan: FolderAutoImportPlan }> {
        const folder = path.dirname(anchorFile.file_path);
        const siblings = (db.prepare(`
            SELECT * FROM UnmappedFiles WHERE library_root = ? AND file_path LIKE ? ESCAPE '\\'
        `).all(anchorFile.library_root, `${folder.replace(/[\\%_]/g, (char) => `\\${char}`)}%`) as any[])
            .map((row) => this.repository.findById(row.id))
            .filter((file): file is UnmappedFile => Boolean(file) && path.dirname(file!.file_path) === folder && file!.reason !== DAMAGED_FILE_REASON);
        const files = siblings.length > 0 ? siblings : [anchorFile];

        const libraries = this.listManualImportLibraries().map((library) => ({ id: library.id, rootPath: library.rootPath }));
        const autoFiles = await this.describeFiles(files, libraries);

        // ADR-13 identification order: own catalog by tags (step 1-2), then an
        // online MusicBrainz lookup that adds a missing release group to the
        // catalog, then AcoustID fingerprints when Lidarr's ShouldFingerprint says so.
        const folderReleaseMbid = parseFolderMbid(path.basename(folder));
        const folderArtistMbid = parseFolderMbid(path.basename(path.dirname(folder)))
            ?? (!folderReleaseMbid ? parseFolderMbid(folder) : null);
        const albumIsFolderName = autoFiles.every((file) => readTag(file.tags, "album") === null);
        completeFromNames(files, autoFiles, libraries);
        const decide = (fingerprints?: FingerprintEvidence) => planFolderAutoImport({
            files: autoFiles,
            libraries,
            findRelease: (releaseMbid) => this.getCanonicalImportRelease(releaseMbid),
            findCandidates: (query) => this.findCatalogCandidates(query),
            folderArtistMbid,
            folderReleaseMbid,
            fingerprints,
        });
        let plan = decide();
        if (plan.decision === "review" && plan.needsEvidence === "online" && options.writeCatalog !== false) {
            const added = await this.addReleaseGroupsOfFolder(describeFolder(autoFiles, folderArtistMbid), options.addNewArtists === true);
            if (added > 0) plan = decide();
        }
        if (plan.decision === "review" && plan.needsEvidence === "online" && albumIsFolderName) {
            const { artistMbid, artistName } = describeFolder(autoFiles, folderArtistMbid);
            const album = findAlbumByTrackTitles(artistMbid ?? artistMbidForName(artistName), autoFiles.map((file) => readTag(file.tags, "title")));
            if (album) {
                for (const file of autoFiles) file.tags = { ...file.tags, album };
                plan = decide();
            }
        }
        // Lidarr ShouldFingerprint (distance > 0.15, extra or missing tracks, worst track > 0.40) decides inside the planner.
        const fingerprintResultsByPath = new Map<string, AcoustIdIdentificationResult>();
        const needsFingerprint = plan.decision === "review" && plan.needsEvidence === "fingerprint";
        if (needsFingerprint) {
            const fingerprints: FingerprintEvidence = new Map();
            for (const file of files) {
                if (file.library_root === "videos" || !fs.existsSync(file.file_path)) continue;
                try {
                    const result = await this.identifyByAcoustId(file.file_path, {});
                    fingerprintResultsByPath.set(file.file_path, result);
                    if (result.candidates.length > 0) fingerprints.set(file.id, result.candidates.map((candidate) => candidate.id));
                } catch (error) {
                    console.warn(`[AutoImport] Fingerprint failed for ${file.file_path}:`, error);
                }
            }
            plan = decide(fingerprints);
        }

        if (plan.decision === "import") {
            const filesById = new Map(files.map((file) => [file.id, file]));
            const getTrack = db.prepare(`
                SELECT track.title, recording.mbid AS recording_mbid
                FROM Tracks track
                JOIN Recordings recording ON recording.id = track.recording_id
                WHERE track.id = ?
            `);
            const hasInjectedIdentifier = this.identifyByAcoustId !== identifyAudioFileByAcoustId;
            let unverified = false;
            for (const mapping of plan.mappings) {
                const file = filesById.get(mapping.unmappedFileId);
                if (!file || file.library_root === "videos") continue;
                if (!fs.existsSync(file.file_path)) {
                    unverified = true;
                    continue;
                }
                const track = getTrack.get(mapping.trackId) as { title: string; recording_mbid: string | null } | undefined;
                if (!track?.recording_mbid) {
                    unverified = true;
                    continue;
                }
                const verification = await verifyAudioFileRecording({
                    filePath: file.file_path,
                    expectedRecordingMbid: track.recording_mbid,
                    expectedTitle: track.title,
                    isConfigured: () => hasInjectedIdentifier || isAcoustIdConfigured(),
                    identify: async (filePath, opts) => {
                        const cached = fingerprintResultsByPath.get(filePath);
                        if (cached) return cached;
                        const result = await this.identifyByAcoustId(filePath, opts);
                        fingerprintResultsByPath.set(filePath, result);
                        return result;
                    },
                });
                if (verification.status === "mismatch") {
                    return {
                        files,
                        plan: {
                            decision: "review",
                            reason: verification.reason ?? `Fingerprint mismatch for ${track.recording_mbid}`,
                        },
                    };
                }
                if (verification.status === "unverified") {
                    unverified = true;
                }
            }
            if (unverified) {
                plan = { ...plan, unverified: true };
            }
        }

        return { files, plan };
    }

    private describeAutoImport(
        folder: string,
        planned: { files: UnmappedFile[]; plan: FolderAutoImportPlan },
        options: { dryRun: boolean; queued?: number },
    ): AutoImportFolderReport {
        const { files, plan } = planned;
        const actions: AutoImportAction[] = [];
        if (plan.decision === "review") {
            actions.push({ type: "review", reason: plan.reason });
            if (plan.needsEvidence === "online") {
                const album = plan.reason.match(/album "([^"]+)"/)?.[1] ?? "";
                if (album) actions.push({ type: "add-missing-release", album });
            }
        } else {
            const monitored = db.prepare(`
                SELECT 1 AS present FROM LibraryEditions
                WHERE library_id = ? AND edition_id = ?
            `).get(plan.libraryId, plan.editionId);
            if (!monitored) {
                actions.push({
                    type: "monitor",
                    libraryId: plan.libraryId,
                    editionId: plan.editionId,
                    selectionMode: "auto",
                    locked: false,
                });
            }
            for (const mapping of plan.mappings) {
                actions.push({
                    type: "import",
                    unmappedFileId: mapping.unmappedFileId,
                    trackId: mapping.trackId,
                    effects: ["rename", "retag", "cover", "register"],
                });
            }
        }
        return {
            folder,
            fileIds: files.map((file) => file.id),
            decision: plan.decision,
            ...(plan.decision === "review"
                ? { reason: plan.reason, ...(plan.needsEvidence ? { needsEvidence: plan.needsEvidence } : {}) }
                : { editionId: plan.editionId, libraryId: plan.libraryId, mappings: plan.mappings }),
            ...(options.queued !== undefined ? { queued: options.queued } : {}),
            filesUntouched: options.dryRun,
            actions,
        };
    }
}

/** Root path of the enabled library that contains filePath (longest match), or null. */
export function libraryRootPathFor(filePath: string, libraries: Array<{ rootPath: string }>): string | null {
    const normalized = filePath.replace(/\\/g, "/");
    let best: string | null = null;
    for (const { rootPath } of libraries) {
        const root = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
        if ((normalized === root || normalized.startsWith(`${root}/`)) && (!best || root.length > best.length)) best = root;
    }
    return best;
}

/** The folder and file names say what the tags leave out. Files in one folder are read together. */
function completeFromNames(files: UnmappedFile[], described: AutoImportFile[], libraries: Array<{ rootPath: string }>): void {
    for (const folder of new Set(files.map((file) => path.dirname(file.file_path)))) {
        const indexes = files.flatMap((file, index) => path.dirname(file.file_path) === folder ? [index] : []);
        const rootPath = libraryRootPathFor(files[indexes[0]].file_path, libraries);
        if (!rootPath) continue;
        fillMissingTags(
            indexes.map((index) => ({ fileName: files[index].filename, tags: described[index].tags })),
            readFolderIdentity(folder, rootPath),
        ).forEach((tags, position) => { described[indexes[position]].tags = tags; });
    }
}

/** Reasons a scan gives a file it only registered. The folder it is in still has to be evaluated. */
const SCAN_REASONS = new Set([ROOT_REVIEW_REASON, NO_CATALOG_RELEASE_REASON]);
const IMPORT_QUEUED_REASON = "Auto-import: identified, import queued";

/** A scan never replaces a file the library already has; a person can, on the Unmapped page. */
function withoutOwnedTracks(plan: FolderAutoImportPlan): FolderAutoImportPlan {
    if (plan.decision !== "import") return plan;
    const owned = db.prepare("SELECT 1 FROM TrackFiles WHERE library_id = ? AND track_id = ? AND file_type = 'track' LIMIT 1");
    const mappings = plan.mappings.filter((mapping) => owned.get(plan.libraryId, mapping.trackId) === undefined);
    return mappings.length > 0
        ? { ...plan, mappings }
        : { decision: "review", reason: "The library already has these tracks" };
}

function isArtistInCatalog(mbid: string): boolean {
    return db.prepare("SELECT 1 FROM ArtistMetadata WHERE mbid = ?").get(mbid) !== undefined;
}

function isReleaseGroupInCatalog(mbid: string): boolean {
    return db.prepare("SELECT 1 FROM AlbumEditions WHERE release_group_mbid = ? LIMIT 1").get(mbid) !== undefined;
}

/**
 * The one album of the artist that has the folder's titles, for a folder whose
 * name does not say ("OPH pt2"). Null when too few titles tell, or two albums fit.
 */
function findAlbumByTrackTitles(artistMbid: string | null, titles: Array<string | null>): string | null {
    const named = titles.filter((title): title is string => Boolean(title));
    if (!artistMbid || named.length < TRACK_TITLE_EVIDENCE_MIN || named.length !== titles.length) return null;
    const rows = db.prepare(`
        SELECT edition.id, album.id AS albumId, album.title AS album, track.title
        FROM AlbumEditions edition
        JOIN Albums album ON album.id = edition.release_group_id
        JOIN Tracks track ON track.album_edition_id = edition.id
        WHERE edition.artist_mbid = ? AND edition.track_count BETWEEN ? AND ?
    `).all(artistMbid, named.length, Math.floor(named.length / TRACK_TITLE_EVIDENCE_SHARE)) as Array<{ id: number; albumId: number; album: string; title: string }>;
    const editions = new Map<number, { albumId: number; album: string; titles: string[] }>();
    for (const row of rows) {
        const edition = editions.get(row.id) ?? { albumId: row.albumId, album: row.album, titles: [] };
        edition.titles.push(row.title);
        editions.set(row.id, edition);
    }
    const fitting = [...editions.values()].filter((edition) =>
        named.filter((title) => edition.titles.some((track) => titleDistance(title, track) <= TRACK_TITLE_DISTANCE)).length
            >= named.length * TRACK_TITLE_EVIDENCE_SHARE);
    return new Set(fitting.map((edition) => edition.albumId)).size === 1 ? fitting[0].album : null;
}

/** Artists of the active catalog source with this very name; the album decides between namesakes. */
async function findArtistMbidsOnline(name: string | null): Promise<string[]> {
    if (!name) return [];
    try {
        const { catalogProviderRegistry } = await import("../catalog/index.js");
        const { artists } = await catalogProviderRegistry.getActive().search(name, { limit: 10, artistsOnly: true });
        return artists.filter((artist) => titleDistance(name, artist.artistname) <= ONLINE_LOOKUP_ARTIST_DISTANCE)
            .map((artist) => artist.id).slice(0, ONLINE_LOOKUP_MAX_ARTISTS);
    } catch (error) {
        console.warn(`[AutoImport] Artist search for "${name}" failed:`, error);
        return [];
    }
}

function artistMbidForName(name: string | null): string | null {
    if (!name) return null;
    const row = db.prepare(`
        SELECT mbid FROM ArtistMetadata WHERE lower(name) = lower(?)
    `).get(name) as { mbid: string } | undefined;
    return row?.mbid ?? null;
}

/** Identity tags in the key names planFolderAutoImport reads. Empty when the file cannot be parsed. */
async function readIdentityTags(filePath: string): Promise<PlanningIdentity> {
    try {
        const parsed = await mm.parseFile(filePath, { skipCovers: true, duration: true });
        const { common } = parsed;
        const tags: Record<string, string> = {};
        const put = (key: string, value: unknown) => {
            if (value !== undefined && value !== null && String(value).trim()) tags[key] = String(value);
        };
        put("MUSICBRAINZ_ALBUMID", common.musicbrainz_albumid);
        // music-metadata names the release-track id musicbrainz_trackid.
        put("MUSICBRAINZ_RELEASETRACKID", common.musicbrainz_trackid);
        put("MUSICBRAINZ_TRACKID", common.musicbrainz_recordingid);
        put("TRACK", common.track?.no);
        put("DISC", common.disk?.no);
        put("DISCTOTAL", common.disk?.of);
        put("TITLE", common.title);
        put("ALBUM", common.album);
        put("ALBUMARTIST", common.albumartist);
        put("ARTIST", common.artist);
        put("MUSICBRAINZ_ALBUMARTISTID", common.musicbrainz_albumartistid?.[0]);
        put("MUSICBRAINZ_RELEASEGROUPID", common.musicbrainz_releasegroupid);
        put("DATE", common.year);
        put("ORIGINALYEAR", common.originalyear);
        put("RELEASECOUNTRY", common.releasecountry);
        put("LABEL", common.label?.[0]);
        put("MUSICBRAINZ_ALBUMCOMMENT", Object.values(parsed.native).flat()
            .find((tag) => /musicbrainz[_ ]album ?comment$/i.test(tag.id))?.value);
        const probed = parsed.format.duration;
        const durationSeconds = typeof probed === "number" && Number.isFinite(probed) && probed > 0 ? probed : null;
        return { tags, durationSeconds };
    } catch {
        return { tags: {}, durationSeconds: null };
    }
}

export function hasArtistCatalogChangedSince(params: {
    artistId?: string | number | null;
    artistName?: string | null;
    since?: string | null;
}): boolean {
    const since = String(params.since || "").trim();
    if (!since) return true;

    let artistRow: { id: number } | undefined;
    const rawId = params.artistId != null ? String(params.artistId).trim() : "";
    if (rawId) {
        artistRow = db.prepare(`
            SELECT id FROM ArtistMetadata WHERE id = ? OR mbid = ? LIMIT 1
        `).get(rawId, rawId) as { id: number } | undefined;
    }
    if (!artistRow && params.artistName) {
        artistRow = db.prepare(`
            SELECT id FROM ArtistMetadata WHERE lower(name) = lower(?) LIMIT 1
        `).get(params.artistName.trim()) as { id: number } | undefined;
    }
    if (!artistRow) {
        return true;
    }

    const changed = db.prepare(`
        SELECT 1 FROM ArtistMetadata am
        WHERE am.id = ?
          AND (
            datetime(am.updated_at) > datetime(?)
            OR EXISTS (
              SELECT 1 FROM Albums a
              WHERE a.artist_metadata_id = am.id
                AND datetime(a.updated_at) > datetime(?)
            )
            OR EXISTS (
              SELECT 1 FROM AlbumEditions ae
              WHERE ae.artist_metadata_id = am.id
                AND datetime(ae.updated_at) > datetime(?)
            )
          )
        LIMIT 1
    `).get(artistRow.id, since, since, since);
    return Boolean(changed);
}

export function isUnmappedFileCheckCurrent(params: {
    fileSize: number | null | undefined;
    fileMtimeMs: number | null | undefined;
    updatedAt: string | null | undefined;
    statsSize: number;
    statsMtimeMs: number;
    artistId?: string | number | null;
    artistName?: string | null;
}): boolean {
    if (params.fileSize == null || params.fileMtimeMs == null || !params.updatedAt) {
        return false;
    }
    if (params.fileSize !== params.statsSize || Math.abs(params.fileMtimeMs - params.statsMtimeMs) >= 1) {
        return false;
    }
    return !hasArtistCatalogChangedSince({
        artistId: params.artistId,
        artistName: params.artistName,
        since: params.updatedAt,
    });
}


/** Known library files that reappear on disk should not stay in the unmapped list. */
export const UNMAPPED_CLEAR_BATCH_SIZE = 200;

export type KnownLibraryPath = { filePath: string; caseInsensitive: boolean };

/** One statement for exact paths, and one for case-insensitive roots. The caller holds the write gate. */
export function clearUnmappedFilesForKnownPaths(paths: KnownLibraryPath[]): number {
    if (paths.length === 0) return 0;
    const exact = [...new Set(paths.flatMap((item) => unicodeSpellings(item.filePath)))];
    const exactResult = db.prepare(`
        DELETE FROM UnmappedFiles WHERE file_path IN (SELECT value FROM json_each(?))
    `).run(JSON.stringify(exact));
    const insensitive = [...new Set(paths.filter((item) => item.caseInsensitive).map((item) => item.filePath))];
    if (insensitive.length === 0) return exactResult.changes;
    const foldedResult = db.prepare(`
        DELETE FROM UnmappedFiles WHERE LOWER(file_path) IN (SELECT LOWER(value) FROM json_each(?))
    `).run(JSON.stringify(insensitive));
    return exactResult.changes + foldedResult.changes;
}

const MULTI_DISC_DIR_RE = /^(.*(?:^|[\\/\s._-])(?:dis[ck]|cd)[\W_]*)\d+$/i;
const VARIOUS_ARTIST_LABELS = new Set(["", "various artists", "various", "va", "unknown"]);

function normalizeDir(dir: string): string {
    return dir.replace(/\\/g, "/").replace(/\/+$/, "");
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseLeadingPositiveInt(value: string | null): number | null {
    if (!value) return null;
    const match = /^\s*(\d+)/.exec(value);
    if (!match) return null;
    const num = Number(match[1]);
    return Number.isInteger(num) && num > 0 ? num : null;
}

function stripBracketQualifiers(value: string): string {
    return value.replace(/\s*[([][^()[\]]*[)\]]/g, " ").replace(/\s+/g, " ").trim();
}

function titleLookupVariants(title: string): string[] {
    const trimmed = title.trim();
    const stripped = stripBracketQualifiers(trimmed);
    const titleCased = (value: string) =>
        value.replace(/\S+/g, (word) => word[0].toUpperCase() + word.slice(1).toLowerCase());
    return [...new Set([trimmed, stripped, titleCased(trimmed), titleCased(stripped)].filter(Boolean))];
}

function readHintFolderIdentity(folder: string): { artist: string | null; album: string | null } {
    const cleaned = stripFolderMbidSuffix(path.basename(folder.replace(/\\/g, "/"))) ?? "";
    const parts = cleaned.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length >= 2) return { artist: parts[0], album: parts.slice(1).join(" - ") };
    return { artist: null, album: parts[0] || null };
}

function withDerivedDisplayFields(file: UnmappedFile): UnmappedFile {
    const detectedTrack = file.detected_track?.trim() || titleFromFileName(file.file_path);
    const audioQuality = file.audio_quality?.trim()
        || getUnmappedMediaMetrics({
            codec: file.codec,
            bitsPerSample: file.bit_depth,
            sampleRate: file.sample_rate,
            bitrate: file.bitrate,
            numberOfChannels: file.channels,
        }).audioQuality;
    if (detectedTrack === file.detected_track && audioQuality === file.audio_quality) {
        return file;
    }
    return { ...file, detected_track: detectedTrack, audio_quality: audioQuality };
}

function mostCommonString(values: Array<string | null>): string | null {
    const counts = new Map<string, { value: string; count: number }>();
    for (const value of values) {
        const trimmed = value?.trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        const existing = counts.get(key);
        if (existing) existing.count++;
        else counts.set(key, { value: trimmed, count: 1 });
    }
    let best: { value: string; count: number } | null = null;
    for (const entry of counts.values()) {
        if (!best || entry.count > best.count) best = entry;
    }
    return best?.value ?? null;
}

function astrcmp(left: string, right: string): number {
    if (!left && !right) return 1;
    if (!left || !right) return 0;
    const maxLen = Math.max(left.length, right.length);
    return (maxLen - levenshtein.get(left, right)) / maxLen;
}

/** Port of Picard's word-based similarity2 (picard/similarity.py). */
export function picardSimilarity(a: string | null | undefined, b: string | null | undefined): number {
    const left = (a ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
    const right = (b ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
    if (!left || !right) return 0;
    if (left === right) return 1;

    let aWords = left.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    let bWords = right.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (aWords.length === 0 || bWords.length === 0) return 0;
    if (aWords.length > bWords.length) {
        const swap = aWords;
        aWords = bWords;
        bWords = swap;
    }
    const remaining = [...bWords];
    let score = 0;
    for (const word of aWords) {
        let bestSim = 0;
        let bestIndex = -1;
        for (let i = 0; i < remaining.length; i++) {
            const sim = astrcmp(word, remaining[i]);
            if (sim > bestSim) {
                bestSim = sim;
                bestIndex = i;
            }
        }
        if (bestIndex >= 0) {
            score += bestSim;
            if (bestSim > 0.6) remaining.splice(bestIndex, 1);
        }
    }
    return score / (aWords.length + remaining.length * 0.4);
}

function hasCommonEntry(values: readonly string[], threshold: number, fuzz: number): boolean {
    if (values.length === 0) return true;
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    const groups = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    let distinctCount = groups.length;
    let mostCommonCount = groups[0][1];
    const mostCommonEntry = groups[0][0];
    for (let i = 1; i < groups.length; i++) {
        const [entry, count] = groups[i];
        if (mostCommonEntry && entry && astrcmp(mostCommonEntry, entry) > fuzz) {
            distinctCount--;
            mostCommonCount += count;
        }
    }
    if (distinctCount > 1 && (distinctCount / values.length > threshold || mostCommonCount / values.length < 1 - threshold)) {
        return false;
    }
    return true;
}

function isVariousArtistsGroup(items: readonly SuggestPreparedFile[]): boolean {
    const artists = items.map((item) => (item.artist ?? "").trim().toLowerCase());
    const mostCommon = mostCommonString(artists) ?? "";
    if (VARIOUS_ARTIST_LABELS.has(mostCommon.toLowerCase()) && artists.some(Boolean)) {
        return true;
    }
    // Without an album tag, differing artists are loose tracks rather than a VA compilation.
    const hasAlbumTag = items.some((item) => Boolean(item.album?.trim()));
    if (!hasAlbumTag) return false;
    return !hasCommonEntry(artists, 0.75, 0.9);
}

function looksLikeSingleRelease(items: readonly SuggestPreparedFile[]): boolean {
    const albumMbids = new Set(items.map((item) => item.albumMbid).filter(Boolean));
    const releaseMbids = new Set(items.map((item) => item.releaseMbid).filter(Boolean));
    if (albumMbids.size > 1 || releaseMbids.size > 1) return false;
    const albums = items.map((item) => (item.album ?? "").trim().toLowerCase());
    if (!hasCommonEntry(albums, 0.25, 0.9)) return false;
    if (!isVariousArtistsGroup(items)) {
        const artists = items.map((item) => (item.artist ?? "").trim().toLowerCase());
        if (!hasCommonEntry(artists, 0.25, 0.9)) return false;
    }
    return true;
}

function groupByDirectoryWithMultiDisc(
    items: readonly SuggestPreparedFile[],
): Array<{ groupKey: string; items: SuggestPreparedFile[] }> {
    const byDir = new Map<string, SuggestPreparedFile[]>();
    for (const item of items) {
        const list = byDir.get(item.dir) ?? [];
        list.push(item);
        byDir.set(item.dir, list);
    }
    const sortedDirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
    const groups: Array<{ groupKey: string; items: SuggestPreparedFile[] }> = [];
    let currentKey = "";
    let currentItems: SuggestPreparedFile[] = [];
    let multiDiscRegex: RegExp | null = null;

    const flush = () => {
        if (currentItems.length > 0) {
            groups.push({ groupKey: currentKey, items: currentItems });
            currentItems = [];
            currentKey = "";
        }
        multiDiscRegex = null;
    };

    for (const dir of sortedDirs) {
        const dirItems = byDir.get(dir) ?? [];
        if (multiDiscRegex && multiDiscRegex.test(dir)) {
            currentItems.push(...dirItems);
            continue;
        }
        flush();
        currentItems = [...dirItems];
        const match = MULTI_DISC_DIR_RE.exec(dir);
        if (match) {
            const root = match[1];
            multiDiscRegex = new RegExp(`^${escapeRegExp(root)}\\d+$`, "i");
            currentKey = root.replace(/[\\/\s._-]+(?:dis[ck]|cd)[\W_]*$/i, "") || dir;
        } else {
            currentKey = dir;
            flush();
        }
    }
    flush();
    return groups;
}

/** Port of Lidarr TrackGroupingService: merge multi-disc subdirs, split heterogeneous folders. */
export function groupTracksForSuggestion(
    items: readonly SuggestPreparedFile[],
): Array<{ groupKey: string; items: SuggestPreparedFile[] }> {
    const out: Array<{ groupKey: string; items: SuggestPreparedFile[] }> = [];
    const unprocessed: SuggestPreparedFile[] = [];

    for (const group of groupByDirectoryWithMultiDisc(items)) {
        if (looksLikeSingleRelease(group.items)) {
            out.push(group);
        } else {
            unprocessed.push(...group.items);
        }
    }

    const byAlbum = new Map<string, SuggestPreparedFile[]>();
    for (const item of unprocessed) {
        const key = (item.album ?? "").trim().toLowerCase();
        const list = byAlbum.get(key) ?? [];
        list.push(item);
        byAlbum.set(key, list);
    }
    const unprocessed2: SuggestPreparedFile[] = [];
    for (const [albumKey, groupItems] of byAlbum) {
        if (albumKey && looksLikeSingleRelease(groupItems)) {
            out.push({ groupKey: `album:${albumKey}`, items: groupItems });
        } else {
            unprocessed2.push(...groupItems);
        }
    }

    const byArtistAlbum = new Map<string, SuggestPreparedFile[]>();
    for (const item of unprocessed2) {
        const artistKey = (item.artist ?? "").trim().toLowerCase();
        const albumKey = (item.album ?? "").trim().toLowerCase();
        const key = `${artistKey}::${albumKey}`;
        const list = byArtistAlbum.get(key) ?? [];
        list.push(item);
        byArtistAlbum.set(key, list);
    }
    for (const [key, groupItems] of byArtistAlbum) {
        out.push({
            groupKey: groupItems.length === 1 ? `${groupItems[0].dir}#${groupItems[0].file.id}` : `group:${key}`,
            items: groupItems,
        });
    }
    return out;
}

function rankSuggestionEditions(
    items: SuggestPreparedFile[],
    editions: SuggestEditionRow[],
    inferredArtist: string | null,
    inferredAlbum: string | null,
): UnmappedSuggestCandidate[] {
    const locals: LocalTrackInfo[] = items.map((item) => ({
        id: item.file.id,
        title: item.title,
        artist: item.artist,
        album: item.album,
        trackNumber: item.trackNumber,
        discNumber: item.discNumber,
        discCount: null,
        year: null,
        country: null,
        label: null,
        disambiguation: null,
        releaseMbid: item.releaseMbid,
        recordingMbid: item.recordingMbid,
        durationSeconds: item.durationSeconds,
    }));
    const localById = new Map(items.map((item) => [item.file.id, item]));
    const releaseMbids = new Set(items.map((item) => item.releaseMbid).filter((v): v is string => Boolean(v)));
    const artistMbids = new Set(items.map((item) => item.artistMbid).filter((v): v is string => Boolean(v)));

    type RankedEntry = UnmappedSuggestCandidate & {
        exactRelease: boolean;
        artistSim: number;
        sortDate: string;
    };

    const bestByAlbum = new Map<number, RankedEntry>();
    for (const edition of editions) {
        const pairing = mapReleaseTracks(locals, edition.tracks);
        const matchedTracks: UnmappedSuggestTrackMatch[] = [];
        let trackSimSum = 0;
        let exactPositionHits = 0;
        for (const pair of pairing.mapping) {
            const local = localById.get(pair.local.id);
            const titleSim = Math.max(
                picardSimilarity(pair.local.title, pair.track.title),
                picardSimilarity(stripBracketQualifiers(pair.local.title ?? ""), stripBracketQualifiers(pair.track.title)),
            );
            const recordingHit = Boolean(pair.local.recordingMbid && pair.local.recordingMbid === pair.track.recordingMbid?.toLowerCase());
            const distNorm = pair.distance.normalized();
            if (!recordingHit && distNorm > 0.6 && titleSim < 0.65) continue;
            const trackScore01 = recordingHit ? 1 : Math.max(0, Math.min(1, 1 - distNorm));
            trackSimSum += trackScore01;
            if (local?.trackNumber && local.trackNumber === pair.track.position) exactPositionHits++;
            matchedTracks.push({
                fileId: pair.local.id,
                trackId: pair.track.id,
                trackTitle: pair.track.title,
                score: Math.round(trackScore01 * 100),
            });
        }

        const albumSim = inferredAlbum
            ? Math.max(
                picardSimilarity(inferredAlbum, edition.editionTitle),
                picardSimilarity(inferredAlbum, edition.albumTitle),
            )
            : 0;
        if (matchedTracks.length === 0 && albumSim < 0.6) continue;

        const artistSim = edition.artistMbid && artistMbids.has(edition.artistMbid.toLowerCase())
            ? 1
            : inferredArtist
                ? picardSimilarity(inferredArtist, edition.artistName)
                : 0;
        const exactRelease = Boolean(edition.editionMbid && releaseMbids.has(edition.editionMbid.toLowerCase()));
        const coverage = matchedTracks.length / items.length;
        const avgTrackSim = matchedTracks.length > 0 ? trackSimSum / matchedTracks.length : 0;
        const trackComponent = coverage * avgTrackSim;
        const artistComponent = inferredArtist || artistMbids.size > 0 ? artistSim : trackComponent;

        const statusLower = (edition.status ?? "").trim().toLowerCase();
        const isCompilation = /compilation/i.test(edition.secondaryTypes ?? "");
        const isStudioAlbum = (edition.primaryType ?? "").toLowerCase() === "album" && !isCompilation;
        let pref = 0;
        if (statusLower === "official") pref += 0.4;
        else if (statusLower === "bootleg") pref -= 0.15;
        if (matchedTracks.length > 0) pref += 0.35 * (exactPositionHits / matchedTracks.length);
        if (edition.monitored) pref += 0.15;
        if (isStudioAlbum) pref += 0.1;
        pref = Math.max(0, Math.min(1, pref));

        let rawScore = inferredAlbum
            ? trackComponent * 0.5 + albumSim * 0.25 + artistComponent * 0.15 + pref * 0.1
            : trackComponent * 0.65 + artistComponent * 0.25 + pref * 0.1;
        if (exactRelease && matchedTracks.length > 0) rawScore = Math.max(rawScore, 0.95);
        const score = Math.round(Math.max(0, Math.min(1, rawScore)) * 100);
        if (score < 35 && !exactRelease) continue;

        const albumTitle = edition.editionTitle || edition.albumTitle;
        const reason = exactRelease
            ? `Matched MusicBrainz release ID (${matchedTracks.length}/${items.length} tracks)`
            : !inferredAlbum && matchedTracks.length > 0
                ? `Matched track "${matchedTracks[0].trackTitle}"${edition.artistName ? ` by ${edition.artistName}` : ""}`
                : `Matched ${matchedTracks.length}/${items.length} tracks on "${albumTitle}"`;

        const candidate: RankedEntry = {
            albumId: edition.albumId,
            albumMbid: edition.albumMbid,
            editionId: edition.editionId,
            editionMbid: edition.editionMbid,
            artistName: edition.artistName,
            albumTitle,
            releaseDate: edition.releaseDate || edition.firstReleaseDate || null,
            score,
            confidence: "low",
            matchedTracks,
            reason,
            exactRelease,
            artistSim,
            sortDate: edition.releaseDate || edition.firstReleaseDate || "9999-99-99",
        };
        const existing = bestByAlbum.get(edition.albumId);
        if (!existing
            || (candidate.exactRelease && !existing.exactRelease)
            || (candidate.exactRelease === existing.exactRelease && (
                candidate.score > existing.score
                || (candidate.score === existing.score && candidate.sortDate < existing.sortDate)
            ))) {
            bestByAlbum.set(edition.albumId, candidate);
        }
    }

    const ranked = [...bestByAlbum.values()]
        .sort((a, b) =>
            b.score - a.score
            || b.matchedTracks.length - a.matchedTracks.length
            || b.artistSim - a.artistSim
            || a.sortDate.localeCompare(b.sortDate)
            || a.editionId - b.editionId,
        )
        .slice(0, SUGGEST_MAX_RESULTS);

    const margin = ranked.length > 1 ? ranked[0].score - ranked[1].score : ranked[0]?.score ?? 0;
    return ranked.map(({ exactRelease: _exact, artistSim: _artistSim, sortDate: _sortDate, ...entry }, index) => {
        let confidence: "high" | "medium" | "low";
        let reason = entry.reason;
        if (index === 0 && entry.score >= SUGGEST_HIGH_SCORE && (ranked.length === 1 || margin >= SUGGEST_HIGH_MARGIN)) {
            confidence = "high";
        } else if (index === 0 && entry.score >= SUGGEST_MEDIUM_SCORE) {
            confidence = "medium";
            if (entry.score >= SUGGEST_HIGH_SCORE && ranked.length > 1 && margin < SUGGEST_HIGH_MARGIN) {
                reason = `${reason} (close runner-up)`;
            }
        } else if (index > 0 && entry.score >= SUGGEST_RUNNER_UP_MEDIUM_SCORE) {
            confidence = "medium";
        } else {
            confidence = "low";
        }
        return { ...entry, confidence, reason };
    });
}
