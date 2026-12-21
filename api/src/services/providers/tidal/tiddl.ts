import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { threadId } from "node:worker_threads";
import { getConfigSection, CONFIG_DIR } from "../../config/config.js";
import { resolveTidalAuthClientConfig } from "../../config/provider-client-config.js";
import {
    checkCommandAvailability,
    checkWritablePath,
    rollupHealthStatus,
    type BackendCapabilitySnapshot,
} from "../../../utils/health.js";

// tiddl resolves its app directory from TIDDL_PATH (default ~/.tiddl). We keep
// every TIDAL plugin artifact together under config/providers/tidal/ so each
// provider's files (token, downloader config/cache) live in one place — the
// pattern future providers (Apple Music, …) follow.
export const TIDAL_PROVIDER_DIR = path.join(CONFIG_DIR, "providers", "tidal");
export const TIDDL_CONFIG_DIR = path.join(TIDAL_PROVIDER_DIR, ".tiddl");
export const TIDDL_AUTH_FILE = path.join(TIDDL_CONFIG_DIR, "auth.json");
export const TIDDL_CONFIG_FILE = path.join(TIDDL_CONFIG_DIR, "config.toml");

export type TiddlTrackQuality = "low" | "normal" | "high" | "max";
export type TiddlVideoQuality = "sd" | "hd" | "fhd";

export function getTiddlBinary(): string {
    return process.env.TIDDL_BIN || "tiddl";
}

export function getTiddlPythonBinary(): string {
    if (process.env.TIDDL_PYTHON_BIN) {
        return process.env.TIDDL_PYTHON_BIN;
    }

    const dockerVenvPython = "/opt/tiddl-venv/bin/python";
    return fs.existsSync(dockerVenvPython) ? dockerVenvPython : "python3";
}

export function getTiddlProgressWrapperScript(): string | null {
    if (process.env.DISCOGENIUS_TIDDL_PROGRESS_WRAPPER === "0") {
        return null;
    }

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
        path.join(process.cwd(), "api", "src", "services", "providers", "tidal", "tiddl-progress-wrapper.py"),
        path.join(process.cwd(), "src", "services", "providers", "tidal", "tiddl-progress-wrapper.py"),
        path.join(currentDir, "tiddl-progress-wrapper.py"),
        path.resolve(currentDir, "../../../../../src/services/providers/tidal/tiddl-progress-wrapper.py"),
    ];

    return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function buildTiddlEnv(): NodeJS.ProcessEnv {
    const client = resolveTidalAuthClientConfig(process.env);
    return {
        ...process.env,
        TIDDL_PATH: TIDDL_CONFIG_DIR,
        // tiddl ships its own embedded OAuth client. The token we sync into
        // auth.json was issued to the Discogenius client, so tiddl must use the
        // same client credentials or its own token refresh would be rejected.
        TIDDL_AUTH: `${client.clientId};${client.clientSecret}`,
        FORCE_COLOR: "1",
        TERM: "xterm-256color",
    };
}

export function ensureTiddlConfigDir(): void {
    if (!fs.existsSync(TIDDL_CONFIG_DIR)) {
        fs.mkdirSync(TIDDL_CONFIG_DIR, { recursive: true });
    }
}

export interface TiddlAuthData {
    token: string | null;
    refresh_token: string | null;
    expires_at: number;
    user_id: string | null;
    country_code: string | null;
}

export interface TiddlAuthTokenInput {
    access_token: string;
    refresh_token?: string | null;
    expires_at?: number | null;
    user?: {
        userId?: number | string | null;
        countryCode?: string | null;
    } | null;
}

/** Rename into place: another tiddl process may be reading the file. */
function replaceTiddlFile(target: string, content: string): void {
    const temporary = `${target}.${process.pid}.${threadId}.tmp`;
    fs.writeFileSync(temporary, content, { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(temporary, target);
}

export function syncTokenToTiddl(token: TiddlAuthTokenInput): void {
    ensureTiddlConfigDir();

    const authData: TiddlAuthData = {
        token: token.access_token,
        refresh_token: token.refresh_token || null,
        expires_at: token.expires_at || Math.floor(Date.now() / 1000) + 3600,
        user_id: token.user?.userId != null ? String(token.user.userId) : null,
        country_code: token.user?.countryCode || null,
    };

    replaceTiddlFile(TIDDL_AUTH_FILE, JSON.stringify(authData));
}

export function readTiddlAuth(): TiddlAuthData | null {
    try {
        if (fs.existsSync(TIDDL_AUTH_FILE)) {
            return JSON.parse(fs.readFileSync(TIDDL_AUTH_FILE, "utf-8")) as TiddlAuthData;
        }
    } catch (error) {
        console.error("[TIDDL] Failed to read auth file:", error);
    }
    return null;
}

export function clearTiddlAuth(): void {
    try {
        if (fs.existsSync(TIDDL_AUTH_FILE)) {
            fs.unlinkSync(TIDDL_AUTH_FILE);
        }
    } catch (error) {
        console.error("[TIDDL] Failed to clear auth file:", error);
    }
}

/**
 * Validate a tiddl-native track quality value (the quality config section
 * already uses tiddl's low/normal/high/max vocabulary).
 */
export function nativeTiddlTrackQuality(value: unknown): TiddlTrackQuality | null {
    const normalized = String(value ?? "").trim().toLowerCase();
    if (normalized === "low" || normalized === "normal" || normalized === "high" || normalized === "max") {
        return normalized;
    }
    return null;
}

/**
 * Map a provider quality tag (LOSSLESS, HIRES_LOSSLESS, DOLBY_ATMOS, ...) to
 * a tiddl track quality. Note the vocabulary clash: TIDAL's "HIGH" tier is
 * 320 kbps AAC (= tiddl "normal"), while tiddl's own "high" means 16-bit
 * FLAC — config values must go through nativeTiddlTrackQuality instead.
 * Falls back to the configured audio quality.
 */
export function mapAudioQualityToTiddl(quality?: string | null): TiddlTrackQuality {
    const normalized = String(quality || "").trim().toUpperCase().replace(/[\s-]+/g, "_");

    switch (normalized) {
        case "LOW":
            return "low";
        case "NORMAL":
        case "HIGH": // TIDAL "HIGH" tier = 320 kbps AAC = tiddl "normal"
            return "normal";
        case "LOSSLESS":
            return "high";
        case "MAX":
        case "MASTER":
        case "MQA":
        case "HI_RES":
        case "HIRES":
        case "HIRES_LOSSLESS":
        case "HI_RES_LOSSLESS":
            return "max";
    }

    if (normalized.includes("ATMOS") || normalized.includes("SPATIAL") || normalized.includes("360")) {
        // Spatial delivery is selected via --dolby-atmos; request the top tier
        // so tiddl never downgrades the container stream.
        return "max";
    }

    return nativeTiddlTrackQuality(getConfigSection('quality')?.audio_quality) ?? "high";
}

const TIDDL_TRACK_QUALITY_RANK: Record<TiddlTrackQuality, number> = {
    low: 0,
    normal: 1,
    high: 2,
    max: 3,
};

/**
 * The configured audio quality acts as a ceiling for stereo downloads: a
 * HIRES_LOSSLESS offer with Audio Quality set to "High" downloads at 16-bit.
 * Spatial requests are exempt — Atmos streams are selected via --dolby-atmos
 * and have no FLAC tier to cap.
 */
export function capTiddlTrackQuality(
    requested: TiddlTrackQuality,
    isSpatial: boolean,
    configuredQuality: TiddlTrackQuality | null = nativeTiddlTrackQuality(getConfigSection("quality")?.audio_quality),
): TiddlTrackQuality {
    if (isSpatial) {
        return requested;
    }
    if (!configuredQuality) {
        return requested;
    }
    return TIDDL_TRACK_QUALITY_RANK[requested] > TIDDL_TRACK_QUALITY_RANK[configuredQuality]
        ? configuredQuality
        : requested;
}

export function mapVideoQualityToTiddl(quality?: string | null): TiddlVideoQuality {
    const normalized = String(quality || "").trim().toLowerCase();
    if (normalized === "sd" || normalized === "hd" || normalized === "fhd") {
        return normalized;
    }
    // TIDAL music videos top out at 1080p, so a 4K app setting clamps here.
    if (normalized === "uhd") {
        return "fhd";
    }

    const configured = String(getConfigSection('quality')?.video_quality || "uhd").toLowerCase();
    if (configured === "sd" || configured === "hd" || configured === "fhd") {
        return configured as TiddlVideoQuality;
    }
    if (configured === "uhd") {
        return "fhd";
    }
    return "fhd";
}

function tomlString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Write tiddl's config.toml from Discogenius settings.
 *
 * tiddl is designed so every download CLI option *defaults to the matching
 * config value* (e.g. `-q` defaults to `[download].track_quality`). So config is
 * the base and CLI args are per-invocation overrides. We lean on that split:
 *
 *   - config.toml (here)       → GLOBAL settings that are identical for every
 *                                download (video quality, threads, skip, singles,
 *                                metadata embedding, templates, cache, m3u).
 *   - CLI args (tiddl-backend) → PER-JOB values that genuinely differ between
 *                                jobs: --path / --scan-path (per-job workspace),
 *                                -q (audio quality cap per offer/slot), -vq
 *                                (video quality from Discogenius settings),
 *                                --dolby-atmos (stereo=allow, spatial=only),
 *                                --videos (album/track=none, video=only).
 *
 * We deliberately do NOT also write the per-job keys here — keeping a single
 * source of truth per setting instead of the old config/args duplication.
 * Downloads land in per-job workspaces; the organizer applies the user's naming
 * config when importing, so the tiddl template only needs to be collision-free
 * within one workspace.
 */
export function syncTiddlSettings(): void {
    ensureTiddlConfigDir();

    const quality = getConfigSection('quality');
    const metadata = getConfigSection('metadata');
    const videoQuality = mapVideoQualityToTiddl(quality?.video_quality);
    const embedCover = quality?.embed_cover !== false;
    const embedLyrics = quality?.embed_lyrics !== false;
    const writeLyricsFile = metadata?.save_lyrics !== false;

    const lines = [
        "# Managed by Discogenius. Manual edits are overwritten on settings sync.",
        "# Global tiddl settings only — per-download values are passed as CLI args.",
        "enable_cache = true",
        "debug = false",
        "",
        "[download]",
        `video_quality = ${tomlString(videoQuality)}`,
        "skip_existing = true",
        "threads_count = 4",
        "singles_filter = \"include\"",
        `write_lrc_file = ${writeLyricsFile}`,
        "",
        "[metadata]",
        "enable = true",
        `lyrics = ${embedLyrics}`,
        `cover = ${embedCover}`,
        "album_review = false",
        "",
        "[templates]",
        // Staging names are provider identities, not user-facing library names.
        // The organizer applies the Discogenius/MusicBrainz naming profile when
        // importing into the managed library.
        "default = \"{album.id}/{item.id}\"",
        "video = \"{item.id}\"",
        "",
        "[m3u]",
        "save = false",
        "",
    ];

    replaceTiddlFile(TIDDL_CONFIG_FILE, lines.join("\n"));
}

export function getTiddlCapabilitySnapshot(): BackendCapabilitySnapshot {
    const configDirCheck = checkWritablePath("tiddl.config", TIDDL_CONFIG_DIR, {
        kind: "dir",
        displayName: "tiddl config directory",
    });

    const commandCheck = checkCommandAvailability("tiddl.command", getTiddlBinary(), "tiddl");

    const auth = readTiddlAuth();
    const authCheck = auth?.token
        ? {
            scope: "tiddl.auth",
            status: "ok" as const,
            message: "tiddl authentication is present",
            details: { path: TIDDL_AUTH_FILE },
        }
        : {
            scope: "tiddl.auth",
            status: "warning" as const,
            message: "tiddl authentication is not present",
            details: { path: TIDDL_AUTH_FILE },
        };

    const checks = [configDirCheck, commandCheck, authCheck];
    const status = rollupHealthStatus(checks);
    const available = !checks.some((check) => check.status === "error");
    const ready = available && Boolean(auth?.token);

    return {
        name: "tiddl",
        required: true,
        status,
        available,
        ready,
        capabilities: {
            audio: true,
            video: true,
            spatialAudio: true,
            highResAudio: true,
        },
        checks,
        notes: !auth?.token ? ["Connect your TIDAL account to enable downloads."] : [],
    };
}
