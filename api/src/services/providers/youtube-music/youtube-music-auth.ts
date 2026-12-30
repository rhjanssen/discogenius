import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { threadId } from "node:worker_threads";

import { CONFIG_DIR } from "../../config/config.js";
import { invalidateYouTubeSessionCapabilities } from "./youtube-premium-probe.js";

interface YouTubeCookies {
  netscape: string;
  cookieHeader: string;
}

export interface YouTubeMusicLogin {
  headers: Record<string, string>;
  cookies: YouTubeCookies;
}

export interface YouTubeMusicCredentialState {
  browserHeadersConfigured: boolean;
  cookiesConfigured: boolean;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const COOKIE_EXPIRY = "2147483647";
const YOUTUBE_MUSIC_COOKIE_HOST = "music.youtube.com";
const YOUTUBE_MUSIC_ORIGIN = `https://${YOUTUBE_MUSIC_COOKIE_HOST}`;
const HTTP_ONLY_PREFIX = "#HttpOnly_";
/** Prefer a full browser UA — a bare "Mozilla/5.0" stub is rejected by some YTM endpoints. */
const DEFAULT_YOUTUBE_MUSIC_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";


/** Headers ytmusicapi / Discogenius actually need — everything else from a fetch paste is dropped. */
const STORED_HEADER_CANONICAL: Record<string, string> = {
  accept: "Accept",
  authorization: "Authorization",
  "content-type": "Content-Type",
  cookie: "Cookie",
  "user-agent": "User-Agent",
  "x-goog-authuser": "X-Goog-AuthUser",
  "x-origin": "x-origin",
  origin: "x-origin",
};

const RESPONSE_BODY_KEYS = new Set([
  "responseContext",
  "contents",
  "trackingParams",
  "frameworkUpdates",
  "continuationContents",
]);

export const YOUTUBE_MUSIC_PROVIDER_DIR = path.join(CONFIG_DIR, "providers", "youtube-music");
export const YOUTUBE_MUSIC_HEADERS_FILE = path.join(YOUTUBE_MUSIC_PROVIDER_DIR, "browser.json");
export const YOUTUBE_MUSIC_COOKIES_FILE = path.join(YOUTUBE_MUSIC_PROVIDER_DIR, "cookies.txt");

function looksLikeYouTubeApiResponseBody(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => RESPONSE_BODY_KEYS.has(key));
}

function extractBalancedObject(source: string, openBraceIndex: number): string | null {
  let depth = 0;
  let inString: '"' | "'" | null = null;
  let escaped = false;
  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
  }
  return null;
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/,\s*([}\]])/gu, "$1");
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractHeadersRecordFromObject(value: Record<string, unknown>): Record<string, unknown> | null {
  if (looksLikeYouTubeApiResponseBody(value)) {
    throw new Error(
      "That JSON is a YouTube Music API response body, not request headers. "
      + "In DevTools → Network, right-click a music.youtube.com/youtubei request → Copy → Copy as fetch (Node.js).",
    );
  }
  const nested = value.headers;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return value;
}

function extractHeadersFromFetchPaste(raw: string): Record<string, unknown> | null {
  const match = /["']?headers["']?\s*:\s*\{/iu.exec(raw);
  if (!match || match.index == null) return null;
  const openBrace = match.index + match[0].length - 1;
  const block = extractBalancedObject(raw, openBrace);
  if (!block) return null;
  return parseJsonObjectLoose(block);
}

function parseColonHeaderDump(raw: string): Record<string, unknown> | null {
  const lines = raw.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const result: Record<string, unknown> = {};
  let matched = 0;
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!HEADER_NAME.test(name) || !value) continue;
    result[name] = value;
    matched += 1;
  }
  return matched >= 2 ? result : null;
}

function coerceHeadersRecord(input: unknown): Record<string, unknown> {
  if (input == null || input === "") return {};

  if (typeof input === "object" && !Array.isArray(input)) {
    const extracted = extractHeadersRecordFromObject(input as Record<string, unknown>);
    return extracted || {};
  }

  if (typeof input !== "string") {
    throw new Error("YouTube Music browser headers must be a JSON object or a Copy as fetch paste.");
  }

  const raw = input.trim();
  if (!raw) return {};

  const fromFetch = extractHeadersFromFetchPaste(raw);
  if (fromFetch) return fromFetch;

  if (raw.startsWith("{")) {
    const parsed = parseJsonObjectLoose(raw);
    if (!parsed) {
      throw new Error("YouTube Music browser headers must be valid JSON or a Copy as Node.js fetch paste.");
    }
    return extractHeadersRecordFromObject(parsed) || {};
  }

  const fromDump = parseColonHeaderDump(raw);
  if (fromDump) return fromDump;

  throw new Error(
    "Could not parse YouTube Music headers. Paste Chrome's \"Copy as Node.js fetch\" for a music.youtube.com/youtubei request, "
    + "or a flat JSON headers object.",
  );
}

function parseHeaders(input: unknown): Record<string, string> {
  const record = coerceHeadersRecord(input);
  const result: Record<string, string> = {};

  for (const [rawName, rawValue] of Object.entries(record)) {
    const name = rawName.trim();
    const canonical = STORED_HEADER_CANONICAL[name.toLowerCase()];
    if (!canonical) continue;
    if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") {
      throw new Error(`YouTube Music browser header ${name} must have a scalar value.`);
    }
    const headerValue = String(rawValue).trim();
    if (/\r|\n|\0/u.test(headerValue)) {
      throw new Error(`YouTube Music browser header ${name} contains an invalid control character.`);
    }
    if (!headerValue) continue;
    // Prefer an explicit x-origin over Origin when both appear in a fetch paste.
    if (canonical === "x-origin" && result["x-origin"] && name.toLowerCase() === "origin") continue;
    result[canonical] = headerValue;
  }

  return result;
}

function normalizeNetscapeCookies(content: string): YouTubeCookies {
  const rows: string[] = [];
  const pairs: string[] = [];
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith(HTTP_ONLY_PREFIX))) continue;
    const fields = line.split("\t");
    if (fields.length < 7) {
      throw new Error("YouTube Music cookies.txt has a malformed Netscape cookie row.");
    }
    const rawDomain = (fields[0] || "").trim();
    const cookieDomain = (rawDomain.startsWith(HTTP_ONLY_PREFIX)
      ? rawDomain.slice(HTTP_ONLY_PREFIX.length)
      : rawDomain).replace(/^\./u, "").toLowerCase();
    const includeSubdomains = (fields[1] || "").trim().toUpperCase();
    const name = fields[5]?.trim() || "";
    const value = fields.slice(6).join("\t").trim();
    if (
      !cookieDomain
      || !["TRUE", "FALSE"].includes(includeSubdomains)
      || !COOKIE_NAME.test(name)
      || /\r|\n|\0/u.test(value)
    ) {
      throw new Error("YouTube Music cookies.txt contains an invalid cookie.");
    }

    const youtubeOwnedDomain = cookieDomain === "youtube.com" || cookieDomain.endsWith(".youtube.com");
    if (!youtubeOwnedDomain) continue;

    rows.push(line);
    pairs.push(`${name}=${value}`);
  }
  if (pairs.length === 0) {
    throw new Error("YouTube Music cookies.txt does not contain any cookies for youtube.com.");
  }

  const namesOnDotYoutube = new Set<string>();
  for (const line of rows) {
    const fields = line.split("\t");
    const domain = (fields[0] || "").replace(/^#HttpOnly_/u, "");
    if (domain === ".youtube.com" && (fields[1] || "").trim().toUpperCase() === "TRUE") {
      namesOnDotYoutube.add((fields[5] || "").trim());
    }
  }
  for (const line of [...rows]) {
    const fields = line.split("\t");
    const domain = (fields[0] || "").replace(/^#HttpOnly_/u, "").replace(/^\./u, "").toLowerCase();
    const includeSubdomains = (fields[1] || "").trim().toUpperCase();
    const name = (fields[5] || "").trim();
    if (domain !== YOUTUBE_MUSIC_COOKIE_HOST || includeSubdomains !== "FALSE" || !name || namesOnDotYoutube.has(name)) {
      continue;
    }
    rows.push([".youtube.com", "TRUE", "/", "TRUE", COOKIE_EXPIRY, name, fields.slice(6).join("\t")].join("\t"));
    namesOnDotYoutube.add(name);
  }

  return {
    netscape: `# Netscape HTTP Cookie File\n# Managed by Discogenius. Manual edits may be overwritten.\n${rows.join("\n")}\n`,
    cookieHeader: pairs.join("; "),
  };
}

function normalizeRawCookieHeader(content: string): YouTubeCookies {
  const raw = content.replace(/^cookie\s*:\s*/iu, "").trim();
  if (/\r|\n|\t|\0/u.test(raw)) {
    throw new Error("A raw YouTube Music Cookie header must be on one line.");
  }
  const rows: string[] = [];
  const pairs: string[] = [];
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!COOKIE_NAME.test(name)) {
      throw new Error(`YouTube Music cookie name is invalid: ${name}`);
    }
    pairs.push(`${name}=${value}`);
    rows.push([".youtube.com", "TRUE", "/", "TRUE", COOKIE_EXPIRY, name, value].join("\t"));
  }
  if (rows.length === 0) {
    throw new Error("YouTube Music cookies must contain at least one name=value pair.");
  }
  return {
    netscape: `# Netscape HTTP Cookie File\n# Managed by Discogenius. Manual edits may be overwritten.\n${rows.join("\n")}\n`,
    cookieHeader: pairs.join("; "),
  };
}

function isNetscapeCookies(content: string): boolean {
  return content.startsWith("#") || /^\S+\t(?:TRUE|FALSE)\t/iu.test(content);
}

export function normalizeYouTubeMusicCookies(input: string): YouTubeCookies {
  const content = input.trim();
  if (content.length > 2_000_000 || content.includes("\0")) {
    throw new Error("YouTube Music cookies are invalid or unexpectedly large.");
  }
  return isNetscapeCookies(content) ? normalizeNetscapeCookies(content) : normalizeRawCookieHeader(content);
}

function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const match = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return match ? headers[match] : undefined;
}

function atomicWrite(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}-${threadId}.tmp`;
  fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Windows does not implement POSIX ownership bits. The provider-owned
    // config directory still keeps these credentials out of application TOML.
  }
}

const SIGNED_IN_COOKIE = /(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID)=/u;
/**
 * Chrome 146 and later bind a Google login to the TPM of a Windows computer.
 * Only that browser can renew these cookies, so Google ends the copy after a few hours.
 */
const BOUND_TO_BROWSER_COOKIE = /(?:^|;\s*)__Secure-[13]PSIDRTS=/u;

/**
 * Read a login from what the user pasted: a copied request (fetch, header
 * lines or JSON), a cookies.txt export or a Cookie header.
 */
export function parseYouTubeMusicLogin(input: unknown): YouTubeMusicLogin {
  const paste = typeof input === "string" ? input.trim() : input;
  if (!paste) throw new Error("Paste the copied request or the cookies of music.youtube.com.");

  const isRequest = typeof paste !== "string"
    || (!isNetscapeCookies(paste) && (/["']?headers["']?\s*:|^\{/iu.test(paste) || /[\r\n]/u.test(paste)));
  const pasted = isRequest ? parseHeaders(paste) : {};
  const cookieText = isRequest ? findHeader(pasted, "cookie") : String(paste);
  if (!cookieText) {
    throw new Error(
      "That request has no cookies in it. Choose \"Copy as fetch (Node.js)\", not \"Copy as fetch\", or paste a cookies.txt export.",
    );
  }
  const cookies = normalizeYouTubeMusicCookies(cookieText);
  if (!SIGNED_IN_COOKIE.test(cookies.cookieHeader)) {
    throw new Error("Those cookies are not from a signed-in session. Sign in at music.youtube.com and copy them again.");
  }
  if (BOUND_TO_BROWSER_COOKIE.test(cookies.cookieHeader)) {
    throw new Error("Your browser ties this login to your computer, so Google ends a copy of it within hours. Sign in with Firefox and copy the request there.");
  }

  const userAgent = findHeader(pasted, "user-agent");
  return {
    cookies,
    headers: {
      Accept: "*/*",
      // ytmusicapi calculates its own hash from the cookies for every request. It
      // only looks at this value to see that the login comes from a browser.
      Authorization: findHeader(pasted, "authorization") ?? "SAPISIDHASH",
      "Content-Type": "application/json",
      Cookie: cookies.cookieHeader,
      "User-Agent": !userAgent || userAgent === "Mozilla/5.0" ? DEFAULT_YOUTUBE_MUSIC_USER_AGENT : userAgent,
      "X-Goog-AuthUser": findHeader(pasted, "x-goog-authuser") ?? "0",
      "x-origin": YOUTUBE_MUSIC_ORIGIN,
    },
  };
}

/** Ask YouTube Music whether it accepts the login. Throws when it does not. */
export async function verifyYouTubeMusicLogin(login: YouTubeMusicLogin, fetchImpl: typeof fetch = fetch): Promise<void> {
  let signedIn: string | undefined;
  try {
    const response = await fetchImpl(`${YOUTUBE_MUSIC_ORIGIN}/`, {
      headers: { Cookie: login.headers.Cookie, "User-Agent": login.headers["User-Agent"] },
      signal: AbortSignal.timeout(20_000),
    });
    signedIn = /"LOGGED_IN":\s*(true|false)/u.exec(await response.text())?.[1];
  } catch (error) {
    throw new Error("Could not reach YouTube Music to check the login. Try again.", { cause: error });
  }
  if (signedIn === "true") return;
  throw new Error(signedIn === "false"
    ? "YouTube no longer accepts these cookies. Sign in again in a private window of Firefox, copy them, and close that window at once."
    : "YouTube Music did not say whether these cookies are signed in. Try again later.");
}

export function saveYouTubeMusicLogin(login: YouTubeMusicLogin): void {
  // The Premium entitlement is a property of the login, so a new login has to
  // re-probe it. Without this the cache would answer for the previous account.
  invalidateYouTubeSessionCapabilities();
  atomicWrite(YOUTUBE_MUSIC_HEADERS_FILE, `${JSON.stringify(login.headers, null, 2)}\n`);
  atomicWrite(YOUTUBE_MUSIC_COOKIES_FILE, login.cookies.netscape);
}

/** The .youtube.com cookies in a cookies.txt, by name. */
function cookieValues(netscape: string): Map<string, string> {
  return new Map(netscape.split(/\r?\n/u)
    .map((line) => line.replace(HTTP_ONLY_PREFIX, "").split("\t"))
    .filter((fields) => fields.length >= 7 && fields[0] === ".youtube.com")
    .map((fields) => [fields[5]!, fields.slice(6).join("\t")]));
}

function keepRenewedCookies(storedPath: string, before: Map<string, string>, after: Map<string, string>): void {
  // YouTube clears LOGIN_INFO when it signs a session out.
  if (!after.has("LOGIN_INFO") || !fs.existsSync(storedPath)) return;
  const stored = fs.readFileSync(storedPath, "utf8");
  const current = cookieValues(stored);
  const renewed = new Map([...after].filter(([name, value]) =>
    // yt-dlp sets its own language and time zone in PREF.
    name !== "PREF" && before.has(name) && before.get(name) !== value
    // A newer value came from another run, or from a login pasted meanwhile.
    && current.get(name) === before.get(name)));
  if (renewed.size === 0) return;

  atomicWrite(storedPath, stored.split("\n").map((line) => {
    const fields = line.split("\t");
    const value = renewed.get(fields[5] ?? "");
    return value === undefined ? line : [...fields.slice(0, 6), value].join("\t");
  }).join("\n"));

  const headersPath = path.join(path.dirname(storedPath), path.basename(YOUTUBE_MUSIC_HEADERS_FILE));
  const headers = loadYouTubeMusicHeaders(headersPath);
  if (!headers?.Cookie) return;
  const cookie = headers.Cookie.split(/;\s*/u).map((pair) => {
    const name = pair.slice(0, pair.indexOf("="));
    return renewed.has(name) ? `${name}=${renewed.get(name)}` : pair;
  }).join("; ");
  atomicWrite(headersPath, `${JSON.stringify({ ...headers, Cookie: cookie }, null, 2)}\n`);
}

/**
 * Run yt-dlp with its own copy of cookies.txt. yt-dlp writes the file back
 * when it exits, so two processes on the stored file can corrupt it. The copy
 * also applies host-only music.youtube.com cookies to .youtube.com. What
 * YouTube renewed during the run is kept, as a browser would.
 */
export async function withYouTubeMusicCookiesCopy<T>(
  work: (cookiesPath: string | null) => Promise<T>,
  storedPath = YOUTUBE_MUSIC_COOKIES_FILE,
): Promise<T> {
  if (!fs.existsSync(storedPath)) return work(null);
  const raw = fs.readFileSync(storedPath, "utf8");
  let cookies = raw;
  try {
    cookies = normalizeYouTubeMusicCookies(raw).netscape;
  } catch {
    // A hand-edited file goes to yt-dlp as it is, which names the bad line.
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-youtube-"));
  try {
    const copy = path.join(directory, "cookies.txt");
    fs.writeFileSync(copy, cookies, { mode: 0o600 });
    try {
      return await work(copy);
    } finally {
      keepRenewedCookies(storedPath, cookieValues(cookies), cookieValues(fs.readFileSync(copy, "utf8")));
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function loadYouTubeMusicHeaders(headersPath = YOUTUBE_MUSIC_HEADERS_FILE): Record<string, string> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(headersPath, "utf8")) as unknown;
    const headers = parseHeaders(parsed);
    return Object.keys(headers).length > 0 ? headers : null;
  } catch {
    return null;
  }
}

export function getYouTubeMusicCredentialState(): YouTubeMusicCredentialState {
  return {
    browserHeadersConfigured: Boolean(loadYouTubeMusicHeaders()),
    cookiesConfigured: fs.existsSync(YOUTUBE_MUSIC_COOKIES_FILE),
  };
}

export function clearYouTubeMusicCredentials(): void {
  invalidateYouTubeSessionCapabilities();
  fs.rmSync(YOUTUBE_MUSIC_HEADERS_FILE, { force: true });
  fs.rmSync(YOUTUBE_MUSIC_COOKIES_FILE, { force: true });
}
