import levenshtein from "fast-levenshtein";
import munkres from "munkres-js";
import type { ImportDecisionMode } from "../import-decision/types.js";

export interface IdentifiableFile {
    id: number;
    filename: string;
    duration?: number | null;
    detected_artist?: string | null;
    detected_album?: string | null;
    detected_track?: string | null;
    file_path?: string | null;
    relative_path?: string | null;
    album_artist?: string | null;
    track_number?: number | null;
    disc_number?: number | null;
}

export interface IdentificationResult {
    fileId: number;
    providerId: string;
}

export interface AlbumIdentificationResult {
    mappedTracks: Record<number, string>;
    matchedCount: number;
    totalFiles: number;
    averageCost: number;
    coverage: number;
    confidence: number;
    closeMatchConfidence: number;
}

export interface AlbumCandidateMatch extends AlbumIdentificationResult {
    album: any;
    albumScore: number;
    combinedScore: number;
    closeMatchScore: number;
}

type TrackDistanceResult = {
    normalizedDistance: number;
    titleSimilarity: number;
    reasons: string[];
};

const DISTANCE_WEIGHTS = {
    track_title: 3,
    track_index: 1,
    track_length: 2,
} as const;

/** The assignment is cubic in the number of tracks and runs on the request thread. */
const MAX_SCORED_TRACKLISTS = 10;

export class IdentificationService {
    private static readonly MAX_ACCEPTABLE_DISTANCE = 0.4;

    private static normalizeText(value?: string | null): string {
        return (value || "")
            .toLowerCase()
            .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
            .replace(/\b(feat|ft|featuring|explicit|clean|remaster(?:ed)?|deluxe|version)\b/g, " ")
            .replace(/[_./\\-]+/g, " ")
            .replace(/[^a-z0-9\s]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    private static getLocalTitle(file: IdentifiableFile): string {
        const fromTags = file.detected_track?.trim();
        if (fromTags) {
            return this.normalizeText(fromTags.replace(/^\s*\d{1,3}\s*[.-]\s+/, ""));
        }

        const baseName = file.filename.replace(/\.[^/.]+$/, "");
        const cleaned = baseName.replace(/^(?:\d{1,2}[-.])?\d{1,3}[.\-_\s]+/, "");
        return this.normalizeText(cleaned);
    }

    /** Track and disc from the tags, else from the file name. A number in a title is part of the title. */
    private static localPosition(file: IdentifiableFile): { disc: number | null; track: number | null } {
        const [, nameDisc, nameTrack] = (file.filename.match(/^\s*(?:cd|dis[ck])?\s*(\d{1,2})[-.](\d{1,3})(?=[\s._-])/i) ?? []).map(Number);
        const track = file.track_number || nameTrack;
        if (track) return { disc: file.disc_number || (track === nameTrack ? nameDisc : null), track };

        const number = file.filename.match(/^\s*(\d{1,3})[.\-_\s]/)
            ?? file.filename.match(/[-_]\s*(\d{1,3})\s*[-_.]/)
            ?? file.filename.match(/\btrack\s*(\d{1,3})/i)
            ?? file.detected_track?.match(/^\s*(\d{1,3})\s*[.-]\s/);
        return { disc: file.disc_number || null, track: Number(number?.[1]) || null };
    }

    private static similarity(left?: string | null, right?: string | null): number {
        const normalizedLeft = this.normalizeText(left);
        const normalizedRight = this.normalizeText(right);
        if (!normalizedLeft || !normalizedRight) return 0;
        const distance = levenshtein.get(normalizedLeft, normalizedRight);
        const maxLength = Math.max(normalizedLeft.length, normalizedRight.length, 1);
        return Math.max(0, 1 - distance / maxLength);
    }

    private static getAlbumScore(files: IdentifiableFile[], album: any): number {
        const albumCandidates = files.map((file) => file.detected_album).filter(Boolean) as string[];
        const primaryAlbum = albumCandidates[0] || null;

        const albumArtist = files.find((file) => file.album_artist)?.album_artist;
        const trackArtists = [...new Set(files.map((file) => file.detected_artist).filter(Boolean))] as string[];
        const remoteArtist = album.artist?.name || album.artist_name || album.artists?.[0]?.name;
        const artistScore = !albumArtist && trackArtists.length > 1 && this.normalizeText(remoteArtist) === "various artists"
            ? 1
            : this.similarity(albumArtist ?? trackArtists[0], remoteArtist);
        const albumScore = this.similarity(primaryAlbum, album.title || album.name);

        const remoteTrackCount = Number(album.numberOfTracks || album.num_tracks || 0);
        const trackCountScore = remoteTrackCount > 0
            ? Math.max(0, 1 - Math.abs(files.length - remoteTrackCount) / Math.max(remoteTrackCount, files.length, 1))
            : 0.5;

        return artistScore * 0.35 + albumScore * 0.45 + trackCountScore * 0.2;
    }

    private static addPenalty(weightedPenalty: { value: number; weight: number; reason: string }, penalties: Array<{ value: number; weight: number; reason: string }>) {
        penalties.push(weightedPenalty);
    }

    private static isPositionMatch(
        local: { disc: number | null; track: number | null },
        disc: number,
        trackNumber: number,
        totalTrackNumber: number,
    ): boolean {
        if (local.disc != null) return local.disc === disc && local.track === trackNumber;
        return local.track === trackNumber
            || local.track === totalTrackNumber
            || local.track === disc * 100 + trackNumber;
    }

    private static calculateTrackDistance(file: IdentifiableFile, track: any, totalTrackNumber: number): TrackDistanceResult {
        const penalties: Array<{ value: number; weight: number; reason: string }> = [];
        const localTitle = this.getLocalTitle(file);
        const titleSimilarity = this.similarity(localTitle, track.title);

        this.addPenalty({
            value: 1 - titleSimilarity,
            weight: DISTANCE_WEIGHTS.track_title,
            reason: "track title",
        }, penalties);

        const localDuration = Number(file.duration || 0);
        const remoteDuration = Number(track.duration ?? (track.length_ms ? Number(track.length_ms) / 1000 : 0));
        if (localDuration > 0 && remoteDuration > 0) {
            const durationDifference = Math.max(0, Math.abs(localDuration - remoteDuration) - 10);
            this.addPenalty({
                value: Math.min(durationDifference, 30) / 30,
                weight: DISTANCE_WEIGHTS.track_length,
                reason: "track length",
            }, penalties);
        }

        const local = this.localPosition(file);
        const remoteTrackNumber = Number(track.trackNumber ?? track.track_number ?? track.position ?? 0);
        if (local.track !== null && remoteTrackNumber > 0) {
            this.addPenalty({
                value: this.isPositionMatch(local, this.mediumOf(track), remoteTrackNumber, totalTrackNumber) ? 0 : 1,
                weight: DISTANCE_WEIGHTS.track_index,
                reason: "track index",
            }, penalties);
        }

        const totalWeight = penalties.reduce((sum, penalty) => sum + penalty.weight, 0);
        const weightedDistance = penalties.reduce((sum, penalty) => sum + penalty.value * penalty.weight, 0);
        const normalizedDistance = totalWeight > 0 ? weightedDistance / totalWeight : 1;

        return {
            normalizedDistance,
            titleSimilarity,
            reasons: penalties.filter((penalty) => penalty.value > 0).map((penalty) => penalty.reason),
        };
    }

    private static mediumOf(track: any): number {
        return Number(track.medium_position ?? track.volumeNumber ?? track.volume_number ?? 1) || 1;
    }

    // Release-wide absolute track number (Lidarr: DistanceCalculator.GetTotalTrackNumber)
    // = per-medium position + count of tracks on all lower-numbered mediums, so
    // disc-2 track-1 scores against "15" (on a 14-track disc 1), not "1".
    private static computeAbsoluteTrackNumbers(tracks: any[]): number[] {
        const mediumSizes = new Map<number, number>();
        for (const track of tracks) {
            const medium = this.mediumOf(track);
            mediumSizes.set(medium, (mediumSizes.get(medium) || 0) + 1);
        }

        return tracks.map((track) => {
            const medium = this.mediumOf(track);
            const position = Number(track.position ?? track.trackNumber ?? track.track_number ?? 0) || 0;
            let lowerMediumOffset = 0;
            for (const [otherMedium, count] of mediumSizes) {
                if (otherMedium < medium) lowerMediumOffset += count;
            }
            return position + lowerMediumOffset;
        });
    }

    private static buildDistanceMatrix(files: IdentifiableFile[], tracks: any[]) {
        const absoluteTrackNumbers = this.computeAbsoluteTrackNumbers(tracks);
        const distances = files.map((file) => tracks.map((track, trackIndex) =>
            this.calculateTrackDistance(file, track, absoluteTrackNumbers[trackIndex])
        ));

        const matrix = distances.map((row) => row.map((distance) => distance.normalizedDistance));

        return { distances, matrix };
    }

    public static solveAssignments(files: IdentifiableFile[], tracks: any[]): AlbumIdentificationResult {
        if (files.length === 0 || tracks.length === 0) {
            return {
                mappedTracks: {},
                matchedCount: 0,
                totalFiles: files.length,
                averageCost: 100,
                coverage: 0,
                confidence: 0,
                closeMatchConfidence: 0,
            };
        }

        const { distances, matrix } = this.buildDistanceMatrix(files, tracks);
        const assignments = munkres(matrix) as Array<[number, number]>;
        const mappedTracks: Record<number, string> = {};
        const acceptedDistances: number[] = [];

        for (const [fileIndex, trackIndex] of assignments) {
            const file = files[fileIndex];
            const track = tracks[trackIndex];
            const distanceResult = distances[fileIndex]?.[trackIndex];
            if (!file || !track || !distanceResult) {
                continue;
            }

            if (distanceResult.normalizedDistance <= this.MAX_ACCEPTABLE_DISTANCE || distanceResult.titleSimilarity >= 0.75) {
                const providerId = String(track.id || track.providerId || track.provider_id || track.mbid || "");
                if (providerId) {
                    mappedTracks[file.id] = providerId;
                    acceptedDistances.push(distanceResult.normalizedDistance);
                }
            }
        }

        const matchedCount = Object.keys(mappedTracks).length;
        const coverage = matchedCount / Math.max(files.length, 1);
        const averageDistance = acceptedDistances.length > 0
            ? acceptedDistances.reduce((sum, distance) => sum + distance, 0) / acceptedDistances.length
            : 1;

        const confidence = coverage >= 0.8
            ? Math.max(0, 1 - averageDistance)
            : Math.max(0, (1 - averageDistance) * coverage);

        const closeMatchConfidence = coverage >= 0.5
            ? Math.max(0, 1 - averageDistance)
            : 0;

        return {
            mappedTracks,
            matchedCount,
            totalFiles: files.length,
            averageCost: averageDistance * 100,
            coverage,
            confidence,
            closeMatchConfidence,
        };
    }

    public static async identifyUnmappedFiles(files: IdentifiableFile[], albumId: string): Promise<AlbumIdentificationResult> {
        const { db } = await import("../../database.js");
        const cleanMbid = albumId.replace(/^mbid-/, "");
        const isMbid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanMbid);

        let tracks: any[] = [];
        if (isMbid) {
            tracks = db.prepare(`
                SELECT
                    t.mbid AS id,
                    t.mbid AS providerId,
                    t.title,
                    t.position AS trackNumber,
                    t.position AS track_number,
                    t.position AS position,
                    t.medium_position AS volumeNumber,
                    t.medium_position AS volume_number,
                    t.medium_position AS medium_position,
                    t.release_mbid AS release_mbid,
                    COALESCE(r.length_ms, t.length_ms, 0) AS length_ms,
                    COALESCE(r.length_ms, t.length_ms, 0) / 1000.0 AS duration
                FROM Tracks t
                JOIN AlbumEditions rel ON rel.mbid = t.release_mbid
                LEFT JOIN Recordings r ON r.mbid = t.recording_mbid
                WHERE rel.release_group_mbid = ? OR rel.mbid = ?
                ORDER BY rel.id, t.medium_position, t.position
            `).all(cleanMbid, cleanMbid) as any[];
        }

        // Each edition is scored on its own (Lidarr: GetBestRelease), so two
        // tracklists never blend into one assignment.
        const editions = new Map<string, any[]>();
        for (const track of tracks) {
            editions.set(track.release_mbid, [...editions.get(track.release_mbid) ?? [], track]);
        }
        const tracklists = new Map([...editions.values()].map((edition) => [
            JSON.stringify(edition.map((track) => [track.medium_position, track.position, track.title, track.length_ms])),
            edition,
        ]));
        const sizeDifference = (edition: any[]) => Math.abs(edition.length - files.length);
        let best = this.solveAssignments(files, []);
        for (const edition of [...tracklists.values()]
            .sort((left, right) => sizeDifference(left) - sizeDifference(right))
            .slice(0, MAX_SCORED_TRACKLISTS)) {
            const result = this.solveAssignments(files, edition);
            if (result.matchedCount > best.matchedCount
                || (result.matchedCount === best.matchedCount && result.averageCost < best.averageCost)) best = result;
        }

        // This scorer currently needs a locally hydrated release tracklist. A
        // remote catalog candidate therefore has to be hydrated before reaching
        // this method; streaming providers are never an identity fallback.
        return best;
    }

    public static async scoreAlbumCandidates(files: IdentifiableFile[], albumCandidates: any[]): Promise<AlbumCandidateMatch[]> {
        const matches: AlbumCandidateMatch[] = [];

        for (const album of albumCandidates) {
            const albumId = album?.id?.toString?.() || album?.provider_id?.toString?.();
            if (!albumId) continue;

            const identification = await this.identifyUnmappedFiles(files, albumId);
            if (identification.matchedCount === 0) continue;

            const albumScore = this.getAlbumScore(files, album);
            const strictMappingScore = identification.confidence;
            const closeMappingScore = identification.closeMatchConfidence;
            const combinedScore = strictMappingScore * 0.65 + albumScore * 0.35;
            const closeMatchScore = closeMappingScore * 0.65 + albumScore * 0.35;

            matches.push({
                ...identification,
                album,
                albumScore,
                combinedScore,
                closeMatchScore,
            });
        }

        return matches.sort((left, right) => right.combinedScore - left.combinedScore);
    }

    public static async findBestAlbumMatch(
        files: IdentifiableFile[],
        albumCandidates: any[],
        mode: ImportDecisionMode = "NewDownload"
    ): Promise<AlbumCandidateMatch | null> {
        const matches = await this.scoreAlbumCandidates(files, albumCandidates);
        const sortedMatches = [...matches].sort((left, right) => {
            if (mode === "ExistingFiles") {
                return right.closeMatchScore - left.closeMatchScore;
            }

            return right.combinedScore - left.combinedScore;
        });
        const bestMatch = sortedMatches[0] ?? null;

        if (!bestMatch) return null;
        if (mode === "ExistingFiles") {
            if (bestMatch.closeMatchConfidence < 0.5 || bestMatch.closeMatchScore < 0.52) return null;
            return bestMatch;
        }

        if (bestMatch.coverage < 0.5 || bestMatch.combinedScore < 0.52) return null;
        return bestMatch;
    }

    public static async identifyAndMapFiles(
        files: any[],
        tidalAlbumId: string
    ): Promise<Record<number, string>> {
        const result = await this.identifyUnmappedFiles(files, tidalAlbumId);
        return result.mappedTracks;
    }
}
