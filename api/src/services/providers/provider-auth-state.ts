import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import { appEvents, AppEvent } from "../commands/app-events.js";
import { normalizeProviderId, TIDAL_SESSION_WAIT_MESSAGE, YOUTUBE_COOKIES_EXPIRED_MESSAGE } from "./provider-auth-error.js";

export type ProviderAuthStatus = "ok" | "needs_reauth" | "unknown";

export interface ProviderAuthCopy {
  provider: string;
  banner: string;
  queueMessage: string;
  href: string;
  settingsLabel: string;
}

export interface ProviderAuthPublic {
  provider: string;
  status: ProviderAuthStatus;
  since: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  accountLabel: string | null;
  credentialSavedAt: string | null;
  credentialAgeDays: number | null;
  ageWarning: string | null;
  held: number;
  banner: string | null;
  queueMessage: string | null;
  href: string | null;
  settingsLabel: string | null;
}

export interface ProviderAuthTransition {
  provider: string;
  status: ProviderAuthStatus;
  transitioned: boolean;
  persisted: boolean;
}

const ARL_WARN_AFTER_DAYS = 75;
const OK_TOUCH_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface ProviderAuthRow {
  provider: string;
  status: ProviderAuthStatus;
  last_ok_at: string | null;
  last_error: string | null;
  since: string | null;
  notified_status: string | null;
  account_label: string | null;
  credential_saved_at: string | null;
  last_probe_at: string | null;
  updated_at: string;
}

let tableReady: boolean | null = null;

export const APPLE_WRAPPER_STUCK_MESSAGE = "Apple decryption server is stuck; restart the wrapper container";

const COPY: Record<string, Omit<ProviderAuthCopy, "provider">> = {
  tidal: {
    banner: "Sign in to Tidal again",
    queueMessage: "Waiting for Tidal login",
    href: "/auth?provider=tidal#provider-connect-tidal",
    settingsLabel: "Go to Tidal login",
  },
  "apple-music": {
    banner: "Apple Music decryption wrapper is not answering",
    queueMessage: "Waiting for the Apple Music decryption wrapper",
    href: "/auth?provider=apple-music",
    settingsLabel: "Go to Apple Music",
  },
  deezer: {
    banner: "Reconnect Deezer",
    queueMessage: "Waiting for Deezer login",
    href: "/auth?provider=deezer#deezer-arl",
    settingsLabel: "Go to Deezer ARL",
  },
  "youtube-music": {
    banner: "YouTube wants to confirm you're not a bot. Add or refresh your YouTube cookies.",
    queueMessage: "Waiting for YouTube's bot check",
    href: "/auth?provider=youtube-music",
    settingsLabel: "Go to YouTube Music",
  },
};

export function providerAuthCopy(provider: string, lastError?: string | null): ProviderAuthCopy {
  const id = normalizeProviderId(provider);
  if (id === "apple-music") {
    if (lastError === APPLE_WRAPPER_STUCK_MESSAGE) {
      return {
        provider: id,
        banner: APPLE_WRAPPER_STUCK_MESSAGE,
        queueMessage: "Waiting for Apple Music wrapper restart",
        href: "/auth?provider=apple-music",
        settingsLabel: "Apple Music",
      };
    }
    const isSessionProblem = Boolean(
      lastError
      && /sign[- ]?in|invalid ckc|session expired|re-authenticate/i.test(lastError)
      && !/unreachable|not answering|crash-loop|stuck/i.test(lastError)
    );
    if (isSessionProblem) {
      return {
        provider: id,
        banner: "Re-authenticate Apple Music",
        queueMessage: "Waiting for Apple Music re-authentication",
        href: "/auth?provider=apple-music",
        settingsLabel: "Re-authenticate Apple Music",
      };
    }
    return { provider: id, ...COPY["apple-music"] };
  }
  if (id === "tidal") {
    const isSessionWait = isTidalSessionWait(lastError);
    if (isSessionWait) {
      return {
        provider: id,
        banner: TIDAL_SESSION_WAIT_MESSAGE,
        queueMessage: "Waiting for Tidal token refresh",
        href: "/auth?provider=tidal#provider-connect-tidal",
        settingsLabel: "Go to Tidal login",
      };
    }
    return { provider: id, ...COPY["tidal"] };
  }
  if (id === "youtube-music" && lastError?.includes(YOUTUBE_COOKIES_EXPIRED_MESSAGE)) {
    return {
      provider: id,
      ...COPY["youtube-music"],
      banner: "Your YouTube cookies have expired. Copy new ones from a private window of Firefox and close that window at once.",
      queueMessage: "Waiting for new YouTube cookies",
    };
  }
  const known = COPY[id];
  if (known) return { provider: id, ...known };
  const label = id || "provider";
  return {
    provider: id,
    banner: `Reconnect ${label}`,
    queueMessage: `Waiting for ${label} login`,
    href: `/auth?provider=${encodeURIComponent(id)}`,
    settingsLabel: `Go to ${label}`,
  };
}

export function isTidalSessionWait(message: string | null | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return lower.includes(TIDAL_SESSION_WAIT_MESSAGE.toLowerCase())
    || lower.includes("waiting for tidal token refresh");
}

export function queueHoldMessage(provider: string, lastError?: string | null): string {
  const error = lastError !== undefined ? lastError : readRow(provider)?.last_error;
  return providerAuthCopy(provider, error).queueMessage;
}

export function authHoldRecord(provider: string, lastError?: string | null): { provider: string; message: string } {
  const error = lastError !== undefined ? lastError : readRow(provider)?.last_error;
  const copy = providerAuthCopy(provider, error);
  return { provider: copy.provider, message: copy.queueMessage };
}

export function authHoldMessageFromPayload(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const message = (value as { message?: unknown }).message;
  return typeof message === "string" && message.trim() ? message : undefined;
}

export function resetProviderAuthCacheForTests(): void {
  tableReady = null;
}

function authTableReady(): boolean {
  if (tableReady === true) return true;
  try {
    const row = db.prepare(`
      SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'ProviderAuthState'
    `).get() as { present?: number } | undefined;
    if (row) tableReady = true;
    return Boolean(row);
  } catch {
    return false;
  }
}

function readRow(provider: string): ProviderAuthRow | null {
  const id = normalizeProviderId(provider);
  if (!id || !authTableReady()) return null;
  try {
    return (db.prepare(`SELECT * FROM ProviderAuthState WHERE provider = ?`).get(id) as ProviderAuthRow | undefined) ?? null;
  } catch {
    return null;
  }
}

/** One indexed read per schedule. Not a write, and not cached across threads. */
export function providersNeedingReauth(): string[] {
  if (!authTableReady()) return [];
  try {
    const rows = db.prepare(`
      SELECT provider FROM ProviderAuthState WHERE status = 'needs_reauth'
    `).all() as Array<{ provider: string }>;
    return rows.map((row) => row.provider);
  } catch {
    return [];
  }
}

export function providerNeedsReauth(provider: string): boolean {
  return readRow(provider)?.status === "needs_reauth";
}

function isoNow(): string {
  return new Date().toISOString();
}

function ageDays(savedAt: string | null, now = Date.now()): number | null {
  if (!savedAt) return null;
  const parsed = Date.parse(savedAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.floor((now - parsed) / 86_400_000);
}

function recentOk(row: ProviderAuthRow | null, now = Date.now()): boolean {
  if (!row?.last_ok_at) return false;
  const parsed = Date.parse(row.last_ok_at);
  return Number.isFinite(parsed) && now - parsed < OK_TOUCH_INTERVAL_MS;
}

function heldCount(provider: string): number {
  if (!provider || !authTableReady()) return 0;
  try {
    const row = db.prepare(`
      SELECT COUNT(*) AS count
      FROM DownloadQueue
      WHERE command_id IS NULL
        AND LOWER(COALESCE(provider, '')) = ?
    `).get(provider) as { count?: number } | undefined;
    return Number(row?.count || 0);
  } catch {
    return 0;
  }
}

const AUTH_HOLD_QUEUE_CHUNK_SIZE = 25;

async function stampHeld(provider: string, message: string): Promise<void> {
  if (!provider) return;
  const rows = db.prepare(`
    SELECT id
    FROM DownloadQueue
    WHERE command_id IS NULL
      AND LOWER(COALESCE(provider, '')) = ?
      AND id NOT IN (
        SELECT id
        FROM DownloadQueue
        WHERE command_id IS NULL
          AND json_valid(payload)
          AND json_extract(payload, '$.authHold.provider') = ?
          AND json_extract(payload, '$.authHold.message') = ?
      )
  `).all(provider, provider, message) as Array<{ id: number }>;
  if (rows.length === 0) return;

  const payload = JSON.stringify({ provider, message });
  const stmt = db.prepare(`
    UPDATE DownloadQueue
    SET payload = json_set(
          CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,
          '$.authHold',
          json(?)
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND command_id IS NULL
      AND EXISTS (
        SELECT 1 FROM ProviderAuthState
        WHERE provider = ? AND status = 'needs_reauth'
      )
  `);
  await runGatedChunkedWrite(
    rows,
    (row) => { stmt.run(payload, row.id, provider); },
    AUTH_HOLD_QUEUE_CHUNK_SIZE,
    "provider-auth:stamp-held",
  );
}

async function clearHeld(provider: string): Promise<void> {
  const rows = db.prepare(`
    SELECT id
    FROM DownloadQueue
    WHERE command_id IS NULL
      AND json_valid(payload)
      AND json_extract(payload, '$.authHold.provider') = ?
  `).all(provider) as Array<{ id: number }>;
  if (rows.length === 0) return;

  const stmt = db.prepare(`
    UPDATE DownloadQueue
    SET payload = json_remove(
          CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,
          '$.authHold'
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND command_id IS NULL
      AND EXISTS (
        SELECT 1 FROM ProviderAuthState
        WHERE provider = ? AND status = 'ok'
      )
  `);
  await runGatedChunkedWrite(
    rows,
    (row) => { stmt.run(row.id, provider); },
    AUTH_HOLD_QUEUE_CHUNK_SIZE,
    "provider-auth:clear-held",
  );
}

function emitTransition(row: ProviderAuthRow): void {
  const copy = row.status === "needs_reauth" ? providerAuthCopy(row.provider, row.last_error) : null;
  appEvents.emit(AppEvent.PROVIDER_AUTH_CHANGED, {
    provider: row.provider,
    status: row.status,
    banner: copy?.banner ?? null,
    queueMessage: copy?.queueMessage ?? null,
    held: row.status === "needs_reauth" ? heldCount(row.provider) : 0,
    href: copy?.href ?? null,
    settingsLabel: copy?.settingsLabel ?? null,
  });
}

function persistRow(row: ProviderAuthRow): void {
  db.prepare(`
    INSERT INTO ProviderAuthState (
      provider, status, last_ok_at, last_error, since, notified_status,
      account_label, credential_saved_at, last_probe_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      status = excluded.status,
      last_ok_at = excluded.last_ok_at,
      last_error = excluded.last_error,
      since = excluded.since,
      notified_status = excluded.notified_status,
      account_label = excluded.account_label,
      credential_saved_at = excluded.credential_saved_at,
      last_probe_at = excluded.last_probe_at,
      updated_at = excluded.updated_at
  `).run(
    row.provider,
    row.status,
    row.last_ok_at,
    row.last_error,
    row.since,
    row.notified_status,
    row.account_label,
    row.credential_saved_at,
    row.last_probe_at,
    row.updated_at,
  );
}

export async function recordProviderAuthFailure(
  provider: string,
  message: string,
): Promise<ProviderAuthTransition> {
  const id = normalizeProviderId(provider);
  if (!id || !authTableReady()) return { provider: id, status: "unknown", transitioned: false, persisted: false };
  const current = readRow(id);
  const truncatedMessage = message.slice(0, 500);
  const messageChanged = current?.last_error !== truncatedMessage;
  // Already held. A second refresh failure must not write or notify again unless
  // Apple Music message changed specifically to the stuck message or Tidal escalates
  // from a session wait to a real expired login.
  if (current?.status === "needs_reauth") {
    const isAppleStuckUpdate = id === "apple-music" && messageChanged && truncatedMessage === APPLE_WRAPPER_STUCK_MESSAGE;
    const isTidalEscalation = id === "tidal" && messageChanged && (
      isTidalSessionWait(current.last_error) && !isTidalSessionWait(truncatedMessage)
    );
    if (!isAppleStuckUpdate && !isTidalEscalation) {
      // Re-run stamping so a crash between persistRow and stampHeld converges.
      await stampHeld(id, providerAuthCopy(id, current.last_error).queueMessage);
      return { provider: id, status: "needs_reauth", transitioned: false, persisted: false };
    }
  }
  const now = isoNow();
  const copy = providerAuthCopy(id, truncatedMessage);
  const row: ProviderAuthRow = {
    provider: id,
    status: "needs_reauth",
    last_ok_at: current?.last_ok_at ?? null,
    last_error: truncatedMessage,
    since: current?.status === "needs_reauth" && current.since ? current.since : now,
    notified_status: "needs_reauth",
    account_label: current?.account_label ?? null,
    credential_saved_at: current?.credential_saved_at ?? null,
    last_probe_at: current?.last_probe_at ?? null,
    updated_at: now,
  };
  await withSqliteWriteGate(() => {
    persistRow(row);
  }, "provider-auth:needs-reauth");
  await stampHeld(id, copy.queueMessage);
  emitTransition(row);
  return { provider: id, status: "needs_reauth", transitioned: current?.status !== "needs_reauth", persisted: true };
}

export interface RecordProviderAuthOkOptions {
  accountLabel?: string | null;
  credentialSavedAt?: string | null;
  probedAt?: string | null;
  force?: boolean;
}

export async function recordProviderAuthOk(provider: string, options: RecordProviderAuthOkOptions = {}): Promise<ProviderAuthTransition> {
  const id = normalizeProviderId(provider);
  if (!id || !authTableReady()) return { provider: id, status: "unknown", transitioned: false, persisted: false };
  const current = readRow(id);
  const now = isoNow();
  const accountLabel = options.accountLabel === undefined ? current?.account_label ?? null : options.accountLabel;
  const credentialSavedAt = options.credentialSavedAt === undefined
    ? current?.credential_saved_at ?? null
    : options.credentialSavedAt;
  const probedAt = options.probedAt === undefined ? current?.last_probe_at ?? null : options.probedAt;
  const labelChanged = (accountLabel ?? null) !== (current?.account_label ?? null);
  const credentialChanged = (credentialSavedAt ?? null) !== (current?.credential_saved_at ?? null);
  const probeChanged = (probedAt ?? null) !== (current?.last_probe_at ?? null);
  const alreadyOk = current?.status === "ok";
  // Steady state: a healthy provider refreshes often. Touch the row at most
  // every 6h unless the account label, saved credential, or probe time changed.
  if (!options.force && alreadyOk && !labelChanged && !credentialChanged && !probeChanged && recentOk(current)) {
    // Re-run clearing so a crash between persistRow and clearHeld converges.
    await clearHeld(id);
    return { provider: id, status: "ok", transitioned: false, persisted: false };
  }
  const transitioned = !alreadyOk;
  // A first successful login is not a recovery. Notify only when leaving needs_reauth.
  const notify = current?.status === "needs_reauth";
  const row: ProviderAuthRow = {
    provider: id,
    status: "ok",
    last_ok_at: now,
    last_error: null,
    since: transitioned ? now : current?.since ?? now,
    notified_status: notify ? "ok" : current?.notified_status ?? null,
    account_label: accountLabel,
    credential_saved_at: credentialSavedAt,
    last_probe_at: probedAt,
    updated_at: now,
  };
  await withSqliteWriteGate(() => {
    persistRow(row);
  }, "provider-auth:ok");
  await clearHeld(id);
  if (notify) emitTransition(row);
  return { provider: id, status: "ok", transitioned, persisted: true };
}

export function providerAuthLastProbeAt(provider: string): string | null {
  return readRow(provider)?.last_probe_at ?? null;
}

export function toPublicProviderAuth(row: ProviderAuthRow, now = Date.now()): ProviderAuthPublic {
  const days = ageDays(row.credential_saved_at, now);
  const ageWarning = row.provider === "deezer" && days != null && days >= ARL_WARN_AFTER_DAYS
    ? `This ARL is ${days} days old. Paste a new one before it expires.`
    : null;
  const copy = row.status === "needs_reauth" ? providerAuthCopy(row.provider, row.last_error) : null;
  return {
    provider: row.provider,
    status: row.status,
    since: row.since,
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
    accountLabel: row.account_label,
    credentialSavedAt: row.credential_saved_at,
    credentialAgeDays: days,
    ageWarning,
    held: row.status === "needs_reauth" ? heldCount(row.provider) : 0,
    banner: copy?.banner ?? null,
    queueMessage: copy?.queueMessage ?? null,
    href: copy?.href ?? null,
    settingsLabel: copy?.settingsLabel ?? null,
  };
}

export function listProviderAuthPublic(): ProviderAuthPublic[] {
  if (!authTableReady()) return [];
  try {
    const rows = db.prepare(`SELECT * FROM ProviderAuthState ORDER BY provider`).all() as ProviderAuthRow[];
    return rows.map((row) => toPublicProviderAuth(row));
  } catch {
    return [];
  }
}

export function readProviderAuthPublic(provider: string): ProviderAuthPublic | null {
  const row = readRow(provider);
  return row ? toPublicProviderAuth(row) : null;
}
