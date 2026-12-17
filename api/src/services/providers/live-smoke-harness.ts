import fs from "node:fs";
import path from "node:path";

import { resolveTidalAuthClientConfig } from "../config/provider-client-config.js";
import { ProviderAuthError } from "./provider-auth-error.js";
import { tidalUnauthorizedRejectsToken, type TidalAuthToken } from "./tidal/tidal-auth.js";
import {
  TIDAL_OPENAPI_ALBUMS_RESPONSE_FIXTURE,
  TIDAL_SESSION_RESPONSE_FIXTURE,
} from "./tidal/tidal-fixtures.js";
import { deezerApiRequest, DeezerApiError } from "./deezer/deezer-api.js";
import {
  createDeezerGwSession,
  DeezerGwApiError,
  type DeezerGwFetchLike,
} from "./deezer/deezer-gw-api.js";
import {
  DEEZER_ALBUM_FIXTURE,
  DEEZER_GET_USER_DATA_FIXTURE,
  DEEZER_TRACK_FIXTURE,
} from "./deezer/deezer-fixtures.js";
import {
  appleMusicApiRequest,
  AppleMusicApiError,
  type FetchLike as AppleFetchLike,
} from "./apple-music/apple-music-api.js";
import {
  fetchAppleMusicWebBearerToken,
  type AppleMusicAuthToken,
} from "./apple-music/apple-music-auth.js";
import {
  ALBUM_RESPONSE as APPLE_ALBUM_FIXTURE,
  TRACK_RESPONSE as APPLE_TRACK_FIXTURE,
  USER_STOREFRONT_RESPONSE as APPLE_STOREFRONT_FIXTURE,
} from "./apple-music/apple-music-fixtures.js";
import {
  PythonYtMusicBridge,
  type YtMusicBridge,
  type YtMusicBridgeOperation,
} from "./youtube-music/ytmusicapi-bridge.js";
import {
  YOUTUBE_MUSIC_ALBUM_FIXTURE,
  YOUTUBE_MUSIC_SEARCH_FIXTURE,
} from "./youtube-music/youtube-music-fixtures.js";

export type LiveSmokeProviderId = "tidal" | "deezer" | "apple-music" | "youtube-music";

export const ALL_LIVE_SMOKE_PROVIDERS: readonly LiveSmokeProviderId[] = [
  "tidal",
  "deezer",
  "apple-music",
  "youtube-music",
] as const;

export const MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER = 5;

/**
 * Globally distributed Bastille release whose UPC and lead-track ISRC already
 * anchor the recorded unit-test fixtures (apple-music-fixtures.ts, spotify-fixtures.ts).
 */
export const KNOWN_LIVE_ALBUM = {
  artist: "Bastille",
  title: "Bad Blood",
  upc: "00602537312733",
  upc12: "602537312733",
  trackTitle: "Pompeii",
  isrc: "GBUM71300776",
} as const;

const PROVIDER_ALIASES: Record<string, LiveSmokeProviderId> = {
  tidal: "tidal",
  deezer: "deezer",
  apple: "apple-music",
  "apple-music": "apple-music",
  applemusic: "apple-music",
  youtube: "youtube-music",
  "youtube-music": "youtube-music",
  youtubemusic: "youtube-music",
  ytmusic: "youtube-music",
};

export function parseLiveSmokeProviders(raw: string | undefined): LiveSmokeProviderId[] {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    return [...ALL_LIVE_SMOKE_PROVIDERS];
  }
  const seen = new Set<LiveSmokeProviderId>();
  const result: LiveSmokeProviderId[] = [];
  for (const part of trimmed.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const mapped = PROVIDER_ALIASES[token];
    if (!mapped) {
      throw new Error(
        `Unknown provider in PROVIDERS: "${token}". Expected a comma list of: tidal, deezer, apple, youtube.`,
      );
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      result.push(mapped);
    }
  }
  return result.length > 0 ? result : [...ALL_LIVE_SMOKE_PROVIDERS];
}

export class RequestBudgetExceededError extends Error {
  constructor(
    public readonly provider: LiveSmokeProviderId,
    public readonly max: number,
  ) {
    super(`[${provider}] Live smoke exceeded maximum request budget (${max}).`);
    this.name = "RequestBudgetExceededError";
  }
}

export class RequestBudget {
  private used = 0;
  readonly endpoints: string[] = [];

  constructor(
    public readonly provider: LiveSmokeProviderId,
    public readonly max: number = MAX_LIVE_SMOKE_REQUESTS_PER_PROVIDER,
  ) {}

  get count(): number {
    return this.used;
  }

  consume(endpointLabel: string, units = 1): void {
    const next = this.used + units;
    if (next > this.max) {
      throw new RequestBudgetExceededError(this.provider, this.max);
    }
    this.used = next;
    this.endpoints.push(sanitizeEndpointForLog(endpointLabel));
  }
}

function sanitizeEndpointForLog(input: string): string {
  try {
    const parsed = new URL(input);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return input.split("?")[0] || input;
  }
}

export type LiveSmokeFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
  text?(): Promise<string>;
  headers?: {
    get?(name: string): string | null;
    getSetCookie?(): string[];
  };
}>;

export function createBudgetedFetch(
  budget: RequestBudget,
  baseFetch: LiveSmokeFetch = fetch as unknown as LiveSmokeFetch,
): LiveSmokeFetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    budget.consume(url);
    return baseFetch(url, init);
  };
}

export class LiveSmokeRegionError extends Error {
  constructor(
    public readonly provider: LiveSmokeProviderId,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "LiveSmokeRegionError";
  }
}

export class LiveSmokeAuthError extends Error {
  constructor(
    public readonly provider: LiveSmokeProviderId,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "LiveSmokeAuthError";
  }
}

export type LiveSmokeErrorKind = "region" | "auth" | "other";

const REGION_ERROR_PATTERNS = [
  /not available in (?:your|this) (?:country|region|location|territory|storefront)/iu,
  /unavailable in (?:your|this) (?:country|region|location|territory|storefront)/iu,
  /geo[\s-]?block/iu,
  /region[\s-]?block/iu,
  /country[\s-]?block/iu,
  /territory restriction/iu,
  /deezer is not available in your country/iu,
  /content is not available in your (?:location|country|region)/iu,
  /video unavailable.*country/iu,
];

const AUTH_ERROR_PATTERNS = [
  /invalid or expired/iu,
  /token has expired/iu,
  /invalid_grant/iu,
  /not authenticated/iu,
  /authentication is missing or expired/iu,
  /please provide authentication/iu,
  /arl is invalid/iu,
  /media-user-token/iu,
  /unauthorized/iu,
  /sign in/iu,
];

const TIDAL_REGION_SUBSTATUSES = new Set([4005, 4006, 4030]);

export function classifyLiveSmokeError(
  provider: LiveSmokeProviderId,
  error: unknown,
  details?: { status?: number; subStatus?: number; bodyText?: string },
): LiveSmokeErrorKind {
  if (error instanceof LiveSmokeRegionError) return "region";
  if (error instanceof LiveSmokeAuthError || error instanceof ProviderAuthError) return "auth";

  const status = details?.status
    ?? (typeof (error as { status?: unknown })?.status === "number"
      ? (error as { status: number }).status
      : undefined);
  const subStatus = details?.subStatus
    ?? (typeof (error as { subStatus?: unknown })?.subStatus === "number"
      ? (error as { subStatus: number }).subStatus
      : undefined);
  const message = error instanceof Error ? error.message : String(error ?? "");
  const haystack = `${message}\n${details?.bodyText ?? ""}`;

  if (status === 451) return "region";
  if (provider === "tidal" && subStatus != null && TIDAL_REGION_SUBSTATUSES.has(subStatus)) {
    return "region";
  }
  if (REGION_ERROR_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return "region";
  }
  if (status === 401) return "auth";
  if (AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return "auth";
  }
  return "other";
}

export interface NamedSecret {
  label: string;
  value: string;
}

const MIN_SECRET_LENGTH = 8;

function pushSecret(target: NamedSecret[], label: string, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length >= MIN_SECRET_LENGTH) {
    target.push({ label, value: trimmed });
  }
}

function readJsonQuietly(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * Collect all secret strings present under `<configDir>/providers/` so the live
 * smoke runner can redact logs and assert that zero secret values were emitted.
 */
export function collectCredentialSecrets(configDir: string): NamedSecret[] {
  const secrets: NamedSecret[] = [];
  const providersDir = path.join(configDir, "providers");

  const tidalToken = readJsonQuietly(path.join(providersDir, "tidal", "token.json"));
  if (tidalToken) {
    pushSecret(secrets, "tidal.access_token", tidalToken.access_token);
    pushSecret(secrets, "tidal.refresh_token", tidalToken.refresh_token);
  }
  const tiddlAuth = readJsonQuietly(path.join(providersDir, "tidal", ".tiddl", "auth.json"));
  if (tiddlAuth) {
    pushSecret(secrets, "tidal.tiddl.token", tiddlAuth.token);
    pushSecret(secrets, "tidal.tiddl.refresh_token", tiddlAuth.refresh_token);
  }

  const deezerAuth = readJsonQuietly(path.join(providersDir, "deezer", "auth.json"));
  if (deezerAuth) {
    pushSecret(secrets, "deezer.arl", deezerAuth.arl);
  }

  const appleToken = readJsonQuietly(path.join(providersDir, "apple-music", "token.json"));
  if (appleToken) {
    pushSecret(secrets, "apple.media_user_token", appleToken.media_user_token);
    pushSecret(secrets, "apple.developer_token", appleToken.developer_token);
  }

  const ytHeaders = readJsonQuietly(path.join(providersDir, "youtube-music", "browser.json"));
  if (ytHeaders) {
    for (const [key, value] of Object.entries(ytHeaders)) {
      const lower = key.toLowerCase();
      if (lower === "cookie" || lower === "authorization") {
        pushSecret(secrets, `youtube.browser.${lower}`, value);
        if (lower === "cookie" && typeof value === "string") {
          for (const pair of value.split(";")) {
            const eq = pair.indexOf("=");
            if (eq > 0) {
              const cookieName = pair.slice(0, eq).trim();
              const cookieVal = pair.slice(eq + 1).trim();
              pushSecret(secrets, `youtube.browser.cookie.${cookieName}`, cookieVal);
            }
          }
        }
      }
    }
  }

  const cookiesPath = path.join(providersDir, "youtube-music", "cookies.txt");
  if (fs.existsSync(cookiesPath)) {
    try {
      const raw = fs.readFileSync(cookiesPath, "utf8");
      for (const line of raw.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_"))) continue;
        const fields = line.split("\t");
        if (fields.length >= 7) {
          const cookieName = fields[5]?.trim() || "cookie";
          const cookieVal = fields.slice(6).join("\t").trim();
          pushSecret(secrets, `youtube.cookies.${cookieName}`, cookieVal);
        }
      }
    } catch {
      // Ignore unreadable cookies file here; the provider check reports missing/invalid creds.
    }
  }

  return secrets;
}

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /(Authorization\s*:\s*Bearer\s+)[^\s,;"]+/giu, replacement: "$1[REDACTED]" },
  { pattern: /(Media-User-Token\s*[:=]\s*)[^\s,;"]+/giu, replacement: "$1[REDACTED]" },
  { pattern: /(SAPISIDHASH\s+)[^\s,;"]+/giu, replacement: "$1[REDACTED]" },
  { pattern: /(\barl=)[0-9a-f]{32,}\b/giu, replacement: "$1[REDACTED]" },
  { pattern: /\beyJ[A-Za-z0-9\-_=]{10,}\.[A-Za-z0-9\-_=]{10,}\.[A-Za-z0-9\-_=]{10,}\b/gu, replacement: "[REDACTED_JWT]" },
  { pattern: /\b[0-9a-f]{192}\b/giu, replacement: "[REDACTED_ARL]" },
];

export function redactSecrets(
  text: string,
  secrets: Iterable<string | NamedSecret> = [],
): string {
  let output = String(text ?? "");
  const values: string[] = [];
  for (const entry of secrets) {
    const val = typeof entry === "string" ? entry : entry.value;
    if (val && val.length >= MIN_SECRET_LENGTH) {
      values.push(val);
    }
  }
  values.sort((a, b) => b.length - a.length);
  for (const value of values) {
    if (output.includes(value)) {
      output = output.split(value).join("[REDACTED]");
    }
  }
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export function assertNoSecretsInOutput(output: string, secrets: readonly NamedSecret[]): void {
  for (const secret of secrets) {
    if (secret.value.length >= MIN_SECRET_LENGTH && output.includes(secret.value)) {
      throw new Error(
        `Secret leak detected in live smoke output for "${secret.label}" (length=${secret.value.length}).`,
      );
    }
  }
  if (/\beyJ[A-Za-z0-9\-_=]{10,}\.[A-Za-z0-9\-_=]{10,}\.[A-Za-z0-9\-_=]{10,}\b/u.test(output)) {
    throw new Error("Unredacted JWT token detected in live smoke output.");
  }
  if (/\b[0-9a-f]{192}\b/iu.test(output)) {
    throw new Error("Unredacted 192-hex ARL token detected in live smoke output.");
  }
}

export async function captureLogsWithRedactionCheck<T>(
  secrets: NamedSecret[],
  fn: (log: (message: string) => void) => Promise<T>,
): Promise<{ result: T; logs: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;

  const formatArgs = (args: unknown[]): string =>
    args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" ");

  console.log = (...args: unknown[]) => {
    const line = formatArgs(args);
    lines.push(line);
    origLog(redactSecrets(line, secrets));
  };
  console.warn = (...args: unknown[]) => {
    const line = formatArgs(args);
    lines.push(line);
    origWarn(redactSecrets(line, secrets));
  };
  console.error = (...args: unknown[]) => {
    const line = formatArgs(args);
    lines.push(line);
    origError(redactSecrets(line, secrets));
  };

  const log = (message: string) => {
    const safe = redactSecrets(message, secrets);
    console.log(safe);
  };

  try {
    const result = await fn(log);
    const combined = lines.join("\n");
    assertNoSecretsInOutput(combined, secrets);
    return { result, logs: combined };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

export interface ShapeDriftReport {
  missingPaths: string[];
  missingOptionalPaths: string[];
  typeMismatches: Array<{ path: string; expected: string; actual: string }>;
  emptyArrays: string[];
  extraPaths: string[];
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isOptionalPath(currentPath: string, optionalSet: ReadonlySet<string>): boolean {
  if (optionalSet.has(currentPath)) return true;
  const withoutRoot = currentPath.replace(/^\$\.?/u, "");
  return optionalSet.has(withoutRoot);
}

/**
 * Recursively compare the structural shape (keys and JSON types, never values)
 * of a live provider response against the recorded fixture used by unit tests.
 */
export function compareResponseShape(
  fixture: unknown,
  live: unknown,
  options: { optionalPaths?: string[] } = {},
): ShapeDriftReport {
  const report: ShapeDriftReport = {
    missingPaths: [],
    missingOptionalPaths: [],
    typeMismatches: [],
    emptyArrays: [],
    extraPaths: [],
  };
  const optionalSet = new Set(options.optionalPaths ?? []);

  function walk(expected: unknown, actual: unknown, currentPath: string): void {
    if (expected === undefined) return;
    if (actual === undefined) {
      if (isOptionalPath(currentPath, optionalSet)) {
        report.missingOptionalPaths.push(currentPath);
      } else {
        report.missingPaths.push(currentPath);
      }
      return;
    }

    const expectedType = jsonTypeOf(expected);
    const actualType = jsonTypeOf(actual);

    if (expectedType === "null") {
      // Fixture explicitly has null; any concrete scalar or null is acceptable.
      return;
    }

    if (expectedType !== actualType) {
      if (actualType === "null" && isOptionalPath(currentPath, optionalSet)) {
        report.missingOptionalPaths.push(currentPath);
        return;
      }
      report.typeMismatches.push({ path: currentPath, expected: expectedType, actual: actualType });
      return;
    }

    if (expectedType === "array") {
      const expectedArr = expected as unknown[];
      const actualArr = actual as unknown[];
      if (expectedArr.length > 0) {
        if (actualArr.length === 0) {
          if (isOptionalPath(currentPath, optionalSet)) {
            report.missingOptionalPaths.push(`${currentPath}[0]`);
          } else {
            report.emptyArrays.push(currentPath);
          }
          return;
        }
        walk(expectedArr[0], actualArr[0], `${currentPath}[0]`);
      }
      return;
    }

    if (expectedType === "object") {
      const expectedObj = expected as Record<string, unknown>;
      const actualObj = actual as Record<string, unknown>;
      for (const key of Object.keys(expectedObj)) {
        const childPath = currentPath === "$" ? `$.${key}` : `${currentPath}.${key}`;
        walk(expectedObj[key], actualObj[key], childPath);
      }
      for (const key of Object.keys(actualObj)) {
        if (!(key in expectedObj)) {
          const childPath = currentPath === "$" ? `$.${key}` : `${currentPath}.${key}`;
          report.extraPaths.push(childPath);
        }
      }
    }
  }

  walk(fixture, live, "$");
  return report;
}

export function hasBreakingShapeDrift(report: ShapeDriftReport): boolean {
  return (
    report.missingPaths.length > 0
    || report.typeMismatches.length > 0
    || report.emptyArrays.length > 0
  );
}

export function formatShapeDriftReport(name: string, report: ShapeDriftReport): string {
  const parts: string[] = [];
  if (report.missingPaths.length > 0) {
    parts.push(`missing=[${report.missingPaths.join(", ")}]`);
  }
  if (report.typeMismatches.length > 0) {
    const formatted = report.typeMismatches
      .map((item) => `${item.path}(expected ${item.expected}, got ${item.actual})`)
      .join(", ");
    parts.push(`typeMismatch=[${formatted}]`);
  }
  if (report.emptyArrays.length > 0) {
    parts.push(`emptyArrays=[${report.emptyArrays.join(", ")}]`);
  }
  if (report.missingOptionalPaths.length > 0) {
    parts.push(`optionalMissing=${report.missingOptionalPaths.length}`);
  }
  if (report.extraPaths.length > 0) {
    const sample = report.extraPaths.slice(0, 6).join(", ");
    const suffix = report.extraPaths.length > 6 ? `, +${report.extraPaths.length - 6} more` : "";
    parts.push(`extraKeys(${report.extraPaths.length})=[${sample}${suffix}]`);
  }
  return parts.length > 0 ? `${name}: ${parts.join(" ")}` : `${name}: exact shape match`;
}

export function assertNoBreakingShapeDrift(name: string, report: ShapeDriftReport): void {
  if (hasBreakingShapeDrift(report)) {
    throw new Error(`Fixture shape drift detected for ${formatShapeDriftReport(name, report)}`);
  }
}

export interface LiveSmokeOutcome {
  provider: LiveSmokeProviderId;
  status: "passed" | "skipped-region";
  requestsUsed: number;
  skipReason?: string;
  driftReports: Array<{ name: string; report: ShapeDriftReport }>;
}

function getJwtExpirySeconds(token: string): number | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as { exp?: number };
    return typeof decoded.exp === "number" ? decoded.exp : undefined;
  } catch {
    return undefined;
  }
}

function isTokenExpired(token: TidalAuthToken, nowMs = Date.now()): boolean {
  const exp = token.expires_at ?? getJwtExpirySeconds(token.access_token);
  if (!exp) return false;
  return exp - Math.floor(nowMs / 1000) <= 60;
}

async function readResponseText(response: { text?(): Promise<string>; json(): Promise<unknown> }): Promise<string> {
  if (typeof response.text === "function") {
    try {
      return await response.text();
    } catch {
      return "";
    }
  }
  try {
    return JSON.stringify(await response.json());
  } catch {
    return "";
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export interface ProviderSmokeRunOptions {
  configDir: string;
  fetchImpl?: LiveSmokeFetch;
  ytMusicBridge?: YtMusicBridge;
  secrets?: NamedSecret[];
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}

/**
 * TIDAL metadata-only live smoke (<= 5 requests):
 * 1. Load token.json from configDir (never writes outside a temp dir; refresh stays in memory).
 * 2. Refresh in-memory if expired or rejected by /v1/sessions.
 * 3. Verify GET /v1/sessions returns real userId + countryCode and compare shape to fixture.
 * 4. Lookup known album by UPC on OpenAPI v2 (with 12-digit UPC fallback) and compare shape.
 */
export async function runTidalLiveSmoke(options: ProviderSmokeRunOptions): Promise<LiveSmokeOutcome> {
  const budget = new RequestBudget("tidal");
  const budgetedFetch = createBudgetedFetch(budget, options.fetchImpl);
  const secrets = options.secrets ?? collectCredentialSecrets(options.configDir);
  const log = options.log ?? (() => {});
  const env = options.env ?? process.env;
  const tokenPath = path.join(options.configDir, "providers", "tidal", "token.json");

  const stored = readJsonQuietly(tokenPath) as TidalAuthToken | null;
  if (!stored?.access_token) {
    throw new LiveSmokeAuthError("tidal", `Missing or invalid TIDAL token file at ${tokenPath}`);
  }
  pushSecret(secrets, "tidal.access_token", stored.access_token);
  pushSecret(secrets, "tidal.refresh_token", stored.refresh_token);

  const client = resolveTidalAuthClientConfig(env);
  pushSecret(secrets, "tidal.client_secret", client.clientSecret);
  let accessToken = stored.access_token;

  const refreshInMemory = async (): Promise<void> => {
    if (!stored.refresh_token) {
      throw new LiveSmokeAuthError("tidal", "TIDAL access token is expired and no refresh_token is stored.", 401);
    }
    const response = await budgetedFetch("https://auth.tidal.com/v1/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": client.authUserAgent,
      },
      body: new URLSearchParams({
        refresh_token: stored.refresh_token,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        grant_type: "refresh_token",
      }).toString(),
    });
    const raw = await readResponseText(response);
    const parsed = parseJsonSafe(raw);
    if (!response.ok || !parsed?.access_token) {
      const errorCode = typeof parsed?.error === "string" ? parsed.error : "";
      const errorDesc = typeof parsed?.error_description === "string" ? parsed.error_description : "";
      const kind = classifyLiveSmokeError("tidal", new Error(`${errorCode} ${errorDesc}`), {
        status: response.status,
        bodyText: raw,
      });
      if (kind === "region") {
        throw new LiveSmokeRegionError("tidal", `TIDAL token refresh geo-blocked (HTTP ${response.status})`, response.status);
      }
      throw new LiveSmokeAuthError(
        "tidal",
        `TIDAL token refresh failed (HTTP ${response.status}${errorCode ? `: ${errorCode}` : ""})`,
        response.status,
      );
    }
    accessToken = String(parsed.access_token);
    pushSecret(secrets, "tidal.refreshed.access_token", accessToken);
    if (typeof parsed.refresh_token === "string") {
      pushSecret(secrets, "tidal.refreshed.refresh_token", parsed.refresh_token);
    }
    log("[live-smoke] tidal: refreshed access token in memory (no writes outside temp dir)");
  };

  const fetchSession = async () => {
    const response = await budgetedFetch("https://api.tidal.com/v1/sessions", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Tidal-Token": client.clientId,
        "User-Agent": client.authUserAgent,
      },
    });
    const raw = await readResponseText(response);
    const parsed = parseJsonSafe(raw);
    return { response, raw, parsed };
  };

  if (isTokenExpired(stored)) {
    await refreshInMemory();
  }

  let sessionResult = await fetchSession();
  if (sessionResult.response.status === 401 && tidalUnauthorizedRejectsToken(sessionResult.parsed)) {
    await refreshInMemory();
    sessionResult = await fetchSession();
  }

  if (!sessionResult.response.ok || !sessionResult.parsed) {
    const subStatus = Number(sessionResult.parsed?.subStatus);
    const kind = classifyLiveSmokeError("tidal", new Error(`TIDAL /v1/sessions HTTP ${sessionResult.response.status}`), {
      status: sessionResult.response.status,
      subStatus: Number.isFinite(subStatus) ? subStatus : undefined,
      bodyText: sessionResult.raw,
    });
    if (kind === "region") {
      return {
        provider: "tidal",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): TIDAL session blocked (HTTP ${sessionResult.response.status})`,
        driftReports: [],
      };
    }
    throw new LiveSmokeAuthError(
      "tidal",
      `TIDAL session check failed (HTTP ${sessionResult.response.status})`,
      sessionResult.response.status,
    );
  }

  const userId = Number(sessionResult.parsed.userId ?? 0);
  const countryCode = String(sessionResult.parsed.countryCode ?? stored.user?.countryCode ?? "").trim();
  if (!Number.isFinite(userId) || userId <= 0 || !countryCode) {
    throw new LiveSmokeAuthError("tidal", "TIDAL /v1/sessions returned missing userId or countryCode.", 401);
  }

  const driftReports: Array<{ name: string; report: ShapeDriftReport }> = [];
  const sessionDrift = compareResponseShape(TIDAL_SESSION_RESPONSE_FIXTURE, sessionResult.parsed);
  driftReports.push({ name: "tidal.session", report: sessionDrift });
  log(`[live-smoke] ${formatShapeDriftReport("tidal.session", sessionDrift)}`);
  assertNoBreakingShapeDrift("tidal.session", sessionDrift);

  // Known album lookup by UPC via OpenAPI v2
  const lookupUpc = async (barcode: string) => {
    const url = `https://openapi.tidal.com/v2/albums?filter%5BbarcodeId%5D=${encodeURIComponent(barcode)}&countryCode=${encodeURIComponent(countryCode)}`;
    const response = await budgetedFetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.api+json",
        "User-Agent": client.authUserAgent,
      },
    });
    const raw = await readResponseText(response);
    const parsed = parseJsonSafe(raw);
    return { response, raw, parsed };
  };

  let albumResult = await lookupUpc(KNOWN_LIVE_ALBUM.upc);
  if (albumResult.response.ok && Array.isArray(albumResult.parsed?.data) && albumResult.parsed.data.length === 0) {
    albumResult = await lookupUpc(KNOWN_LIVE_ALBUM.upc12);
  }

  if (!albumResult.response.ok || !albumResult.parsed) {
    const subStatus = Number(albumResult.parsed?.subStatus);
    const kind = classifyLiveSmokeError("tidal", new Error(`TIDAL album UPC lookup HTTP ${albumResult.response.status}`), {
      status: albumResult.response.status,
      subStatus: Number.isFinite(subStatus) ? subStatus : undefined,
      bodyText: albumResult.raw,
    });
    if (kind === "region") {
      return {
        provider: "tidal",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): TIDAL album lookup geo-blocked (HTTP ${albumResult.response.status})`,
        driftReports,
      };
    }
    if (kind === "auth") {
      throw new LiveSmokeAuthError("tidal", `TIDAL album lookup unauthorized (HTTP ${albumResult.response.status})`, albumResult.response.status);
    }
    throw new Error(`TIDAL album UPC lookup failed (HTTP ${albumResult.response.status})`);
  }

  const albumDrift = compareResponseShape(TIDAL_OPENAPI_ALBUMS_RESPONSE_FIXTURE, albumResult.parsed, {
    optionalPaths: [
      "$.data[0].attributes.explicit",
      "$.data[0].attributes.mediaTags",
      "$.data[0].attributes.releaseDate",
    ],
  });
  driftReports.push({ name: "tidal.openapi.albums", report: albumDrift });
  log(`[live-smoke] ${formatShapeDriftReport("tidal.openapi.albums", albumDrift)}`);
  assertNoBreakingShapeDrift("tidal.openapi.albums", albumDrift);

  log(`[live-smoke] tidal: ok (country=${countryCode}, requests=${budget.count}/${budget.max})`);
  return {
    provider: "tidal",
    status: "passed",
    requestsUsed: budget.count,
    driftReports,
  };
}

/**
 * Deezer metadata-only live smoke (<= 5 requests):
 * 1. Load ARL from configDir/providers/deezer/auth.json.
 * 2. Call createDeezerGwSession (deezer.ping + deezer.getUserData) with set-cookie stripped so
 *    nothing writes outside the temp dir; assert real USER_ID > 0 and compare getUserData shape.
 * 3. Lookup known album by UPC (/album/upc:...) with 12-digit UPC / ISRC fallback and compare shape.
 */
export async function runDeezerLiveSmoke(options: ProviderSmokeRunOptions): Promise<LiveSmokeOutcome> {
  const budget = new RequestBudget("deezer");
  const budgetedFetch = createBudgetedFetch(budget, options.fetchImpl);
  const secrets = options.secrets ?? collectCredentialSecrets(options.configDir);
  const log = options.log ?? (() => {});
  const authPath = path.join(options.configDir, "providers", "deezer", "auth.json");

  const stored = readJsonQuietly(authPath) as { arl?: string } | null;
  const arl = String(stored?.arl ?? "").trim();
  if (!arl) {
    throw new LiveSmokeAuthError("deezer", `Missing or invalid Deezer ARL file at ${authPath}`);
  }
  pushSecret(secrets, "deezer.arl", arl);

  let rawUserDataBody: unknown = null;
  const gwFetch: DeezerGwFetchLike = async (input, init) => {
    const response = await budgetedFetch(input, init);
    const body = await response.json();
    if (input.includes("method=deezer.getUserData")) {
      rawUserDataBody = body;
    }
    return {
      ok: response.ok,
      status: response.status,
      // Omit Set-Cookie so createDeezerGwSession never writes rotated ARLs outside the temp dir.
      headers: undefined,
      async json() {
        return body;
      },
    };
  };

  let session;
  try {
    session = await createDeezerGwSession(arl, gwFetch);
  } catch (error) {
    const status = error instanceof DeezerGwApiError ? error.status : undefined;
    const kind = classifyLiveSmokeError("deezer", error, { status });
    if (kind === "region") {
      return {
        provider: "deezer",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): ${redactSecrets(error instanceof Error ? error.message : String(error), secrets)}`,
        driftReports: [],
      };
    }
    if (kind === "auth" || status === 401) {
      throw new LiveSmokeAuthError("deezer", redactSecrets(error instanceof Error ? error.message : String(error), secrets), status);
    }
    throw error;
  }

  pushSecret(secrets, "deezer.sid", session.sid);
  pushSecret(secrets, "deezer.apiToken", session.apiToken);

  if (!Number.isFinite(session.userId) || session.userId <= 0) {
    throw new LiveSmokeAuthError("deezer", "Deezer getUserData did not return a valid USER_ID.", 401);
  }

  const driftReports: Array<{ name: string; report: ShapeDriftReport }> = [];
  if (rawUserDataBody) {
    const userDataDrift = compareResponseShape(DEEZER_GET_USER_DATA_FIXTURE, rawUserDataBody, {
      optionalPaths: [
        "$.results.USER.BLOG_NAME",
        "$.results.USER.OFFER_NAME",
        "$.results.USER.COUNTRY",
      ],
    });
    driftReports.push({ name: "deezer.getUserData", report: userDataDrift });
    log(`[live-smoke] ${formatShapeDriftReport("deezer.getUserData", userDataDrift)}`);
    assertNoBreakingShapeDrift("deezer.getUserData", userDataDrift);
  }

  const apiFetch = async (input: string, init?: { headers?: Record<string, string> }) => {
    const response = await budgetedFetch(input, init);
    return {
      ok: response.ok,
      status: response.status,
      json: () => response.json(),
    };
  };

  let albumPayload: unknown = null;
  let usedTrackIsrcFallback = false;
  try {
    albumPayload = await deezerApiRequest(`/album/upc:${KNOWN_LIVE_ALBUM.upc}`, apiFetch);
  } catch (firstError) {
    const firstKind = classifyLiveSmokeError("deezer", firstError, {
      status: firstError instanceof DeezerApiError ? firstError.status : undefined,
    });
    if (firstKind === "region") {
      return {
        provider: "deezer",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): ${redactSecrets(firstError instanceof Error ? firstError.message : String(firstError), secrets)}`,
        driftReports,
      };
    }
    try {
      albumPayload = await deezerApiRequest(`/album/upc:${KNOWN_LIVE_ALBUM.upc12}`, apiFetch);
    } catch {
      try {
        albumPayload = await deezerApiRequest(`/track/isrc:${KNOWN_LIVE_ALBUM.isrc}`, apiFetch);
        usedTrackIsrcFallback = true;
      } catch (fallbackError) {
        const fallbackKind = classifyLiveSmokeError("deezer", fallbackError, {
          status: fallbackError instanceof DeezerApiError ? fallbackError.status : undefined,
        });
        if (fallbackKind === "region") {
          return {
            provider: "deezer",
            status: "skipped-region",
            requestsUsed: budget.count,
            skipReason: `skipped (region): ${redactSecrets(fallbackError instanceof Error ? fallbackError.message : String(fallbackError), secrets)}`,
            driftReports,
          };
        }
        throw fallbackError;
      }
    }
  }

  if (usedTrackIsrcFallback) {
    const trackDrift = compareResponseShape(DEEZER_TRACK_FIXTURE, albumPayload, {
      optionalPaths: [
        "$.title_version",
        "$.release_date",
        "$.gain",
        "$.contributors",
        "$.artist.nb_fan",
        "$.album.upc",
        "$.album.nb_tracks",
        "$.album.duration",
        "$.album.explicit_lyrics",
        "$.album.artist",
        "$.album.contributors",
      ],
    });
    driftReports.push({ name: "deezer.track.isrc", report: trackDrift });
    log(`[live-smoke] ${formatShapeDriftReport("deezer.track.isrc", trackDrift)}`);
    assertNoBreakingShapeDrift("deezer.track.isrc", trackDrift);
  } else {
    const albumDrift = compareResponseShape(DEEZER_ALBUM_FIXTURE, albumPayload, {
      optionalPaths: [
        "$.artist.nb_fan",
        "$.artist.link",
        "$.contributors[0].nb_fan",
        "$.contributors[0].link",
      ],
    });
    driftReports.push({ name: "deezer.album.upc", report: albumDrift });
    log(`[live-smoke] ${formatShapeDriftReport("deezer.album.upc", albumDrift)}`);
    assertNoBreakingShapeDrift("deezer.album.upc", albumDrift);
  }

  log(`[live-smoke] deezer: ok (country=${session.country}, requests=${budget.count}/${budget.max})`);
  return {
    provider: "deezer",
    status: "passed",
    requestsUsed: budget.count,
    driftReports,
  };
}

/**
 * Apple Music metadata-only live smoke (<= 5 requests):
 * 1. Load token.json from configDir/providers/apple-music/token.json.
 * 2. Resolve bearer token (developer_token or web bearer token, never printed).
 * 3. Verify /v1/me/storefront with stored media-user-token and compare shape.
 * 4. Lookup known album by UPC (/v1/catalog/{sf}/albums?filter[upc]=...) with ISRC fallback and compare shape.
 */
export async function runAppleMusicLiveSmoke(options: ProviderSmokeRunOptions): Promise<LiveSmokeOutcome> {
  const budget = new RequestBudget("apple-music");
  const budgetedFetch = createBudgetedFetch(budget, options.fetchImpl);
  const secrets = options.secrets ?? collectCredentialSecrets(options.configDir);
  const log = options.log ?? (() => {});
  const tokenPath = path.join(options.configDir, "providers", "apple-music", "token.json");

  const stored = readJsonQuietly(tokenPath) as AppleMusicAuthToken | null;
  if (!stored?.media_user_token) {
    throw new LiveSmokeAuthError("apple-music", `Missing or invalid Apple Music token file at ${tokenPath}`);
  }
  pushSecret(secrets, "apple.media_user_token", stored.media_user_token);
  pushSecret(secrets, "apple.developer_token", stored.developer_token);

  let resolvedToken: AppleMusicAuthToken = { ...stored };
  if (!resolvedToken.developer_token) {
    const webBearer = await fetchAppleMusicWebBearerToken();
    pushSecret(secrets, "apple.web_bearer_token", webBearer);
    resolvedToken = { ...resolvedToken, developer_token: webBearer };
  }

  const appleFetch: AppleFetchLike = async (url, init) => {
    const response = await budgetedFetch(url, init);
    return {
      ok: response.ok,
      status: response.status,
      json: () => response.json(),
      text: response.text ? () => response.text!() : undefined,
      headers: response.headers?.get ? { get: (name: string) => response.headers!.get!(name) } : undefined,
    };
  };

  let storefrontPayload: { data?: Array<{ id?: string }> };
  try {
    storefrontPayload = await appleMusicApiRequest<{ data?: Array<{ id?: string }> }>(
      "/v1/me/storefront",
      { fetchImpl: appleFetch, token: resolvedToken },
    );
  } catch (error) {
    const status = error instanceof AppleMusicApiError ? error.status : undefined;
    const kind = classifyLiveSmokeError("apple-music", error, { status });
    if (kind === "region") {
      return {
        provider: "apple-music",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): ${redactSecrets(error instanceof Error ? error.message : String(error), secrets)}`,
        driftReports: [],
      };
    }
    if (status === 401 || status === 403 || kind === "auth") {
      throw new LiveSmokeAuthError(
        "apple-music",
        `Apple Music /v1/me/storefront auth failed (HTTP ${status ?? "unknown"})`,
        status,
      );
    }
    throw error;
  }

  const storefront = String(storefrontPayload.data?.[0]?.id || resolvedToken.storefront || "").trim().toLowerCase();
  if (!storefront) {
    throw new LiveSmokeAuthError("apple-music", "Apple Music /v1/me/storefront returned no storefront.", 401);
  }

  const driftReports: Array<{ name: string; report: ShapeDriftReport }> = [];
  const storefrontDrift = compareResponseShape(APPLE_STOREFRONT_FIXTURE, storefrontPayload);
  driftReports.push({ name: "apple.storefront", report: storefrontDrift });
  log(`[live-smoke] ${formatShapeDriftReport("apple.storefront", storefrontDrift)}`);
  assertNoBreakingShapeDrift("apple.storefront", storefrontDrift);

  let catalogPayload: { data?: unknown[] } | null = null;
  let usedIsrcFallback = false;
  try {
    catalogPayload = await appleMusicApiRequest<{ data?: unknown[] }>(
      `/v1/catalog/${encodeURIComponent(storefront)}/albums?filter%5Bupc%5D=${encodeURIComponent(KNOWN_LIVE_ALBUM.upc)}`,
      { fetchImpl: appleFetch, token: resolvedToken },
    );
    if (!catalogPayload.data?.length) {
      catalogPayload = await appleMusicApiRequest<{ data?: unknown[] }>(
        `/v1/catalog/${encodeURIComponent(storefront)}/songs?filter%5Bisrc%5D=${encodeURIComponent(KNOWN_LIVE_ALBUM.isrc)}`,
        { fetchImpl: appleFetch, token: resolvedToken },
      );
      usedIsrcFallback = true;
    }
  } catch (error) {
    const status = error instanceof AppleMusicApiError ? error.status : undefined;
    const kind = classifyLiveSmokeError("apple-music", error, { status });
    if (kind === "region") {
      return {
        provider: "apple-music",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): ${redactSecrets(error instanceof Error ? error.message : String(error), secrets)}`,
        driftReports,
      };
    }
    if (status === 401 || kind === "auth") {
      throw new LiveSmokeAuthError("apple-music", `Apple Music catalog lookup unauthorized (HTTP ${status ?? "unknown"})`, status);
    }
    throw error;
  }

  if (usedIsrcFallback) {
    const trackDrift = compareResponseShape(APPLE_TRACK_FIXTURE, catalogPayload, {
      optionalPaths: [
        "$.data[0].attributes.contentRating",
        "$.data[0].attributes.audioTraits",
      ],
    });
    driftReports.push({ name: "apple.catalog.songs.isrc", report: trackDrift });
    log(`[live-smoke] ${formatShapeDriftReport("apple.catalog.songs.isrc", trackDrift)}`);
    assertNoBreakingShapeDrift("apple.catalog.songs.isrc", trackDrift);
  } else {
    const albumDrift = compareResponseShape(APPLE_ALBUM_FIXTURE, catalogPayload, {
      optionalPaths: [
        "$.data[0].attributes.contentRating",
        "$.data[0].attributes.audioTraits",
        "$.data[0].attributes.editorialVideo",
      ],
    });
    driftReports.push({ name: "apple.catalog.albums.upc", report: albumDrift });
    log(`[live-smoke] ${formatShapeDriftReport("apple.catalog.albums.upc", albumDrift)}`);
    assertNoBreakingShapeDrift("apple.catalog.albums.upc", albumDrift);
  }

  log(`[live-smoke] apple-music: ok (storefront=${storefront}, requests=${budget.count}/${budget.max})`);
  return {
    provider: "apple-music",
    status: "passed",
    requestsUsed: budget.count,
    driftReports,
  };
}

/**
 * YouTube Music metadata-only live smoke (<= 5 requests):
 * 1. Verify browser.json exists and is valid JSON object under configDir/providers/youtube-music/.
 * 2. Run one album search via ytmusicapi bridge and compare shape to fixture.
 * 3. Lookup the matched album via get_album and compare shape to fixture.
 */
export async function runYouTubeMusicLiveSmoke(options: ProviderSmokeRunOptions): Promise<LiveSmokeOutcome> {
  const budget = new RequestBudget("youtube-music");
  const secrets = options.secrets ?? collectCredentialSecrets(options.configDir);
  const log = options.log ?? (() => {});
  const headersPath = path.join(options.configDir, "providers", "youtube-music", "browser.json");

  const storedHeaders = readJsonQuietly(headersPath);
  if (!storedHeaders || Object.keys(storedHeaders).length === 0) {
    throw new LiveSmokeAuthError("youtube-music", `Missing or invalid YouTube Music browser.json at ${headersPath}`);
  }

  const baseBridge: YtMusicBridge = options.ytMusicBridge ?? new PythonYtMusicBridge({ headersPath });
  const budgetedBridge: YtMusicBridge = {
    async request<T = unknown>(operation: YtMusicBridgeOperation, payload: Record<string, unknown> = {}): Promise<T> {
      const units = operation === "search" && Array.isArray(payload.types)
        ? Math.max(1, payload.types.length)
        : 1;
      budget.consume(`ytmusicapi://${operation}`, units);
      return baseBridge.request<T>(operation, payload);
    },
  };

  let searchPayload: { albums?: Array<{ browseId?: string }> };
  try {
    searchPayload = await budgetedBridge.request<{ albums?: Array<{ browseId?: string }> }>("search", {
      query: `${KNOWN_LIVE_ALBUM.artist} ${KNOWN_LIVE_ALBUM.title}`,
      types: ["albums"],
      limit: 5,
    });
  } catch (error) {
    const kind = classifyLiveSmokeError("youtube-music", error);
    if (kind === "region") {
      return {
        provider: "youtube-music",
        status: "skipped-region",
        requestsUsed: budget.count,
        skipReason: `skipped (region): ${redactSecrets(error instanceof Error ? error.message : String(error), secrets)}`,
        driftReports: [],
      };
    }
    if (kind === "auth") {
      throw new LiveSmokeAuthError(
        "youtube-music",
        redactSecrets(error instanceof Error ? error.message : String(error), secrets),
        401,
      );
    }
    throw error;
  }

  const driftReports: Array<{ name: string; report: ShapeDriftReport }> = [];
  const searchDrift = compareResponseShape(YOUTUBE_MUSIC_SEARCH_FIXTURE, searchPayload, {
    optionalPaths: [
      "$.artists",
      "$.tracks",
      "$.videos",
      "$.albums[0].trackCount",
      "$.albums[0].tracks",
      "$.albums[0].year",
      "$.albums[0].type",
    ],
  });
  driftReports.push({ name: "youtube-music.search", report: searchDrift });
  log(`[live-smoke] ${formatShapeDriftReport("youtube-music.search", searchDrift)}`);
  assertNoBreakingShapeDrift("youtube-music.search", searchDrift);

  const browseId = String(searchPayload.albums?.[0]?.browseId ?? "").trim();
  if (browseId) {
    let albumPayload: unknown;
    try {
      albumPayload = await budgetedBridge.request("get_album", { id: browseId });
    } catch (error) {
      const kind = classifyLiveSmokeError("youtube-music", error);
      if (kind === "region") {
        return {
          provider: "youtube-music",
          status: "skipped-region",
          requestsUsed: budget.count,
          skipReason: `skipped (region): ${redactSecrets(error instanceof Error ? error.message : String(error), secrets)}`,
          driftReports,
        };
      }
      if (kind === "auth") {
        throw new LiveSmokeAuthError(
          "youtube-music",
          redactSecrets(error instanceof Error ? error.message : String(error), secrets),
          401,
        );
      }
      throw error;
    }

    const albumDrift = compareResponseShape(YOUTUBE_MUSIC_ALBUM_FIXTURE, albumPayload, {
      optionalPaths: [
        "$.browseId",
        "$.year",
        "$.type",
        "$.tracks[0].duration",
        "$.tracks[0].artists[0].id",
      ],
    });
    driftReports.push({ name: "youtube-music.get_album", report: albumDrift });
    log(`[live-smoke] ${formatShapeDriftReport("youtube-music.get_album", albumDrift)}`);
    assertNoBreakingShapeDrift("youtube-music.get_album", albumDrift);
  }

  log(`[live-smoke] youtube-music: ok (requests=${budget.count}/${budget.max})`);
  return {
    provider: "youtube-music",
    status: "passed",
    requestsUsed: budget.count,
    driftReports,
  };
}
