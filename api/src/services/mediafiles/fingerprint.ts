import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { resolveAcoustIdClientId } from '../config/provider-client-config.js';
import { Config } from '../config/config.js';
import { getDiscogeniusUserAgent } from '../config/user-agent.js';

/** A recording as AcoustID knows it; it leaves title and length out for some. */
export interface AcoustIdRecording {
    id: string;
    title: string | null;
    durationSeconds: number | null;
    /** How many people sent this recording in for the fingerprint. A wrong one has a few, the right one thousands. */
    sources: number;
}

export interface AcoustIdLookupResult {
    id: string;
    score: number | null;
    recordings: AcoustIdRecording[];
}

export interface AcoustIdInput {
    fingerprint: string;
    duration: number;
}

export type AcoustIdLookupStatus =
    | "matched"
    | "no_match"
    | "missing_client"
    | "invalid_input"
    | "service_error";

export interface AcoustIdLookupOutcome {
    status: AcoustIdLookupStatus;
    matches: AcoustIdLookupResult[];
    cached: boolean;
    error?: string;
}

type AcoustIdPost = (
    url: string,
    data: Buffer,
    config: Record<string, unknown>,
) => Promise<{ status?: number; headers?: Record<string, unknown>; data?: any }>;

export interface AcoustIdLookupOptions {
    /** Explicit null/blank exercises the missing-client boundary. */
    clientId?: string | null;
    post?: AcoustIdPost;
    bypassCache?: boolean;
    /** Override minimum delay between uncached AcoustID requests (default 350ms <= 3 req/s). */
    minIntervalMs?: number;
    /** Override HTTP 429 retry backoff delays in milliseconds. */
    retryDelaysMs?: readonly number[];
}

export function isAcoustIdConfigured(): boolean {
    return Boolean(
        resolveAcoustIdClientId({
            env: process.env,
            appConfig: Config.getAppConfig(),
        }),
    );
}

const MUSICBRAINZ_MIN_REQUEST_INTERVAL_MS = 1100;
let musicBrainzRequestChain: Promise<void> = Promise.resolve();
let lastMusicBrainzRequestAt = 0;

const ACOUSTID_MIN_REQUEST_INTERVAL_MS = 350;
const ACOUSTID_DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
let acoustIdRequestChain: Promise<void> = Promise.resolve();
let lastAcoustIdRequestAt = 0;

const ACOUSTID_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ACOUSTID_CACHE_MAX_ENTRIES = 256;
const acoustIdLookupCache = new Map<string, {
    expiresAt: number;
    outcome: Omit<AcoustIdLookupOutcome, "cached">;
}>();

export function getMusicBrainzHeaders() {
    return {
        "User-Agent": getDiscogeniusUserAgent("metadata identity"),
    };
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function scheduleAcoustIdRequest<T>(
    request: () => Promise<T>,
    minIntervalMs: number = ACOUSTID_MIN_REQUEST_INTERVAL_MS,
): Promise<T> {
    const interval = Math.max(0, minIntervalMs);
    const run = acoustIdRequestChain.then(async () => {
        if (interval > 0 && lastAcoustIdRequestAt > 0) {
            const elapsed = Date.now() - lastAcoustIdRequestAt;
            if (elapsed < interval) {
                await delay(interval - elapsed);
            }
        }

        lastAcoustIdRequestAt = Date.now();
        return request();
    });

    acoustIdRequestChain = run.then(() => undefined, () => undefined);
    return run;
}

export async function scheduleMusicBrainzRequest<T>(request: () => Promise<T>): Promise<T> {
    const run = musicBrainzRequestChain.then(async () => {
        const elapsed = Date.now() - lastMusicBrainzRequestAt;
        if (elapsed < MUSICBRAINZ_MIN_REQUEST_INTERVAL_MS) {
            await delay(MUSICBRAINZ_MIN_REQUEST_INTERVAL_MS - elapsed);
        }

        lastMusicBrainzRequestAt = Date.now();
        return request();
    });

    musicBrainzRequestChain = run.then(() => undefined, () => undefined);
    return run;
}

export async function requestMusicBrainzJson<T = any>(url: string): Promise<T> {
    return scheduleMusicBrainzRequest(async () => {
        const response = await axios.get(url, {
            timeout: 30_000,
            headers: getMusicBrainzHeaders(),
        });
        return response.data as T;
    });
}

function findWingetFpcalcPath(): string {
    if (process.platform !== 'win32') {
        return '';
    }

    const packagesDir = path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
    if (!fs.existsSync(packagesDir)) {
        return '';
    }

    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('AcoustID.Chromaprint')) {
            continue;
        }

        const packageRoot = path.join(packagesDir, entry.name);
        const nestedDirs = fs.readdirSync(packageRoot, { withFileTypes: true })
            .filter((child) => child.isDirectory())
            .map((child) => path.join(packageRoot, child.name));

        for (const candidateDir of [packageRoot, ...nestedDirs]) {
            const candidateBinary = path.join(candidateDir, 'fpcalc.exe');
            if (fs.existsSync(candidateBinary)) {
                return candidateBinary;
            }
        }
    }

    return '';
}

function resolveFpcalcBinary(): string {
    const override = process.env.FPCALC_PATH;
    const defaultBinary = process.platform === 'win32' ? 'fpcalc.exe' : 'fpcalc';

    if (!override) {
        const wingetBinary = findWingetFpcalcPath();
        if (wingetBinary) {
            return wingetBinary;
        }

        return defaultBinary;
    }

    try {
        const stat = fs.statSync(override);
        if (stat.isDirectory()) {
            return path.join(override, defaultBinary);
        }
    } catch {
        // Fall back to using the override as a direct binary path.
    }

    return override;
}

function parseFpcalcOutput(rawOutput: string): { duration: number; fingerprint: string } {
    const pairs = rawOutput
        .split(/\r?\n/g)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
            const separatorIndex = line.indexOf('=');
            if (separatorIndex <= 0) return null;
            return [
                line.slice(0, separatorIndex).trim().toUpperCase(),
                line.slice(separatorIndex + 1).trim(),
            ] as const;
        })
        .filter(Boolean) as Array<readonly [string, string]>;

    const output = Object.fromEntries(pairs);
    const fingerprint = output.FINGERPRINT || '';
    const duration = Number.parseInt(output.DURATION || '0', 10);

    if (!fingerprint) {
        throw new Error('fpcalc did not return a fingerprint');
    }

    return {
        duration: Number.isFinite(duration) ? duration : 0,
        fingerprint,
    };
}

/**
 * Generate a Chromaprint audio fingerprint using fpcalc.
 * Rejects cleanly when fpcalc is unavailable so callers can degrade gracefully.
 */
export async function generateFingerprint(
    filePath: string,
    timeoutMs = 120_000,
): Promise<{ duration: number, fingerprint: string }> {
    return new Promise((resolve, reject) => {
        const fpcalcBinary = resolveFpcalcBinary();
        const child = spawn(fpcalcBinary, [filePath], {
            windowsHide: true,
        });

        let stdout = '';
        let stderr = '';
        let settled = false;
        let forceKillTimer: NodeJS.Timeout | null = null;
        let timedOut = false;

        const clearTimers = () => {
            clearTimeout(timeoutTimer);
            if (forceKillTimer) clearTimeout(forceKillTimer);
        };
        const timeoutTimer = setTimeout(() => {
            timedOut = true;
            try {
                child.kill('SIGTERM');
            } catch {
                // ignore
            }
            forceKillTimer = setTimeout(() => {
                try {
                    child.kill('SIGKILL');
                } catch {
                    // ignore
                }
            }, 2_000);
            forceKillTimer.unref?.();
        }, timeoutMs);
        timeoutTimer.unref?.();

        const rejectOnce = (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimers();
            reject(error);
        };

        child.on('error', (error) => {
            rejectOnce(new Error(`fpcalc unavailable: ${error.message}`));
        });

        child.stdout.on('data', (chunk: Buffer | string) => {
            stdout += chunk.toString();
        });

        child.stderr.on('data', (chunk: Buffer | string) => {
            stderr += chunk.toString();
        });

        child.on('close', (code) => {
            if (settled) return;
            settled = true;
            clearTimers();

            if (timedOut) {
                reject(new Error(`fpcalc timed out after ${timeoutMs}ms`));
                return;
            }

            // Exit code 3 is fpcalc's minor decoding warning; accept it when a
            // valid fingerprint was emitted (matching Picard).
            if (code !== 0 && code !== 3) {
                reject(new Error(stderr.trim() || `fpcalc exited with code ${code}`));
                return;
            }

            try {
                resolve(parseFpcalcOutput(stdout));
            } catch (error: any) {
                reject(new Error(
                    code === 3
                        ? (stderr.trim() || `fpcalc exited with code ${code}`)
                        : (error?.message || 'Failed to parse fpcalc output'),
                ));
            }
        });
    });
}

function mapAcoustIdResults(results: any[]): AcoustIdLookupResult[] {
    return results
        .map((result: any) => {
            const recordings = new Map<string, AcoustIdRecording>();
            for (const recording of Array.isArray(result?.recordings) ? result.recordings : []) {
                const id = String(recording?.id || "").trim();
                if (!id || recordings.has(id)) continue;
                const duration = Number(recording.duration);
                recordings.set(id, {
                    id,
                    title: recording.title ? String(recording.title) : null,
                    durationSeconds: duration > 0 ? Math.round(duration) : null,
                    sources: Number(recording.sources) || 1,
                });
            }
            return {
                id: String(result?.id || "").trim(),
                score: typeof result?.score === "number" && Number.isFinite(result.score) ? result.score : null,
                recordings: [...recordings.values()],
            };
        })
        .filter((result) => result.id || result.recordings.length > 0);
}

function acoustIdCacheKey(fingerprint: string, duration: number, clientId: string): string {
    return createHash("sha256")
        .update(`${clientId}\0${Math.round(duration)}\0${fingerprint}`)
        .digest("hex");
}

function cacheAcoustIdOutcome(
    key: string,
    outcome: Omit<AcoustIdLookupOutcome, "cached">,
): void {
    if (acoustIdLookupCache.size >= ACOUSTID_CACHE_MAX_ENTRIES) {
        const oldest = acoustIdLookupCache.keys().next().value;
        if (oldest) acoustIdLookupCache.delete(oldest);
    }
    acoustIdLookupCache.set(key, {
        expiresAt: Date.now() + ACOUSTID_CACHE_TTL_MS,
        outcome,
    });
}

export function clearAcoustIdLookupCacheForTest(): void {
    acoustIdLookupCache.clear();
}

export async function lookupAcoustIdDetailed(
    input: AcoustIdInput,
    options: AcoustIdLookupOptions = {},
): Promise<AcoustIdLookupOutcome> {
    const fingerprint = String(input.fingerprint || "").trim();
    const duration = Number(input.duration);
    if (!fingerprint || !Number.isFinite(duration) || duration <= 0) {
        return {
            status: "invalid_input",
            matches: [],
            cached: false,
            error: "A non-empty fingerprint and positive duration are required",
        };
    }

    const explicitlyConfigured = Object.prototype.hasOwnProperty.call(options, "clientId");
    const clientId = String(
        explicitlyConfigured
            ? options.clientId ?? ""
            : resolveAcoustIdClientId({
                env: process.env,
                appConfig: Config.getAppConfig(),
            }),
    ).trim();
    if (!clientId) {
        return {
            status: "missing_client",
            matches: [],
            cached: false,
            error: "AcoustID client key is not configured",
        };
    }

    const cacheKey = acoustIdCacheKey(fingerprint, duration, clientId);
    if (!options.bypassCache) {
        const cached = acoustIdLookupCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return { ...cached.outcome, cached: true };
        }
        if (cached) acoustIdLookupCache.delete(cacheKey);
    }

    const params = new URLSearchParams({
        client: clientId,
        format: "json",
        meta: "recordings sources",
        duration: String(Math.round(duration)),
        fingerprint,
    });

    const body = gzipSync(Buffer.from(params.toString(), "utf8"));
    const retryDelaysMs = options.retryDelaysMs ?? ACOUSTID_DEFAULT_RETRY_DELAYS_MS;
    const minIntervalMs = options.minIntervalMs ?? ACOUSTID_MIN_REQUEST_INTERVAL_MS;

    try {
        const post = options.post ?? (axios.post.bind(axios) as AcoustIdPost);
        let response: { status?: number; headers?: Record<string, unknown>; data?: any } | undefined;

        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
            response = await scheduleAcoustIdRequest(
                () => post(
                    "https://api.acoustid.org/v2/lookup",
                    body,
                    {
                        timeout: 10000,
                        headers: {
                            "Content-Type": "application/x-www-form-urlencoded",
                            "Content-Encoding": "gzip",
                        },
                        validateStatus: (status: number) => status < 500,
                    },
                ),
                minIntervalMs,
            );

            // AcoustID error code 14 is TooManyRequests (code 5 is Internal error).
            const isRateLimited = response.status === 429 || response.data?.error?.code === 14;
            if (!isRateLimited || attempt === retryDelaysMs.length) {
                break;
            }

            const retryAfterHeader = response.headers?.["retry-after"] ?? response.headers?.["Retry-After"];
            const retryAfterSec = typeof retryAfterHeader === "string" || typeof retryAfterHeader === "number"
                ? Number(retryAfterHeader)
                : Number.NaN;
            const backoffMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(30_000, Math.round(retryAfterSec * 1000))
                : retryDelaysMs[attempt];
            if (backoffMs > 0) {
                await scheduleAcoustIdRequest(async () => undefined, backoffMs);
            }
        }

        if (
            !response
            || (typeof response.status === "number" && response.status >= 400)
            || response.data?.status !== "ok"
        ) {
            return {
                status: "service_error",
                matches: [],
                cached: false,
                error: String(
                    response?.data?.error?.message
                    || response?.data?.error?.code
                    || response?.data?.error
                    || `AcoustID returned HTTP ${response?.status ?? "error"}`,
                ),
            };
        }

        const matches = mapAcoustIdResults(
            Array.isArray(response.data?.results) ? response.data.results : [],
        );
        const outcome: Omit<AcoustIdLookupOutcome, "cached"> = {
            status: matches.length > 0 ? "matched" : "no_match",
            matches,
        };
        cacheAcoustIdOutcome(cacheKey, outcome);
        return { ...outcome, cached: false };
    } catch (error: any) {
        return {
            status: "service_error",
            matches: [],
            cached: false,
            error: error?.message || String(error),
        };
    }
}

/** The recording MusicBrainz merged this one into, or the same id when it was not merged. Null when nobody answers. */
export async function resolveMergedRecording(recordingId: string): Promise<string | null> {
    try {
        const { catalogProviderRegistry } = await import("../catalog/index.js");
        const known = await catalogProviderRegistry.getActive().getRecording?.(recordingId);
        if (known?.mbid) return known.mbid;
        const url = `https://musicbrainz.org/ws/2/recording/${encodeURIComponent(recordingId)}?fmt=json`;
        return (await requestMusicBrainzJson<{ id?: string }>(url)).id ?? null;
    } catch (error: any) {
        if (error?.response?.status !== 404) {
            console.warn(`[Fingerprint] MusicBrainz lookup failed for ${recordingId}:`, error?.message || error);
        }
        return null;
    }
}
