import { db } from "../../database.js";
import type { PushService } from "../../contracts/config.js";
import { appEvents, AppEvent, type ProviderAuthChangedEventPayload } from "../commands/app-events.js";
import { CommandNames } from "../commands/command-names.js";
import { HISTORY_EVENT_TYPES } from "../commands/history-events.js";
import { getConfigSection } from "../config/config.js";
import { TIDAL_SESSION_WAIT_MESSAGE } from "../providers/provider-auth-error.js";
import { listProviderAuthPublic } from "../providers/provider-auth-state.js";

const TIMEOUT_MS = 15_000;
const ALBUMS_NAMED = 10;

type PushMessage = { title: string; message: string };
type PushRequest = { url: string; headers?: Record<string, string>; body: Record<string, unknown> };

const REQUESTS: Record<PushService, (address: string, token: string, push: PushMessage) => PushRequest> = {
  // Published as JSON to the server: a header cannot carry every character of a title.
  ntfy: (address, token, { title, message }) => {
    const url = new URL(address);
    const path = url.pathname.split("/");
    const topic = decodeURIComponent(path.pop() ?? "");
    if (!topic) throw new Error("the address has no topic");
    url.pathname = path.join("/") || "/";
    return { url: url.href, headers: token ? { Authorization: `Bearer ${token}` } : undefined, body: { topic, title, message } };
  },
  gotify: (address, token, push) => ({ url: `${address}/message`, headers: { "X-Gotify-Key": token }, body: { ...push, priority: 5 } }),
  apprise: (address, _token, { title, message }) => ({ url: address, body: { title, body: message } }),
};

/** Throws with a reason that never contains the token or the topic: who knows a topic can read it. */
export async function sendPushMessage(push: PushMessage): Promise<void> {
  const { service, url, token } = getConfigSection("notifications");
  let response: Response;
  try {
    const request = REQUESTS[service](url, token, push);
    response = await fetch(request.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...request.headers },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const { code, message } = cause as NodeJS.ErrnoException;
    throw new Error(code === "ERR_INVALID_URL" ? "the address is not valid" : message || code);
  }
  if (response.status === 401 || response.status === 403) throw new Error("the token was refused");
  if (!response.ok) throw new Error(`the server answered ${response.status}`);
}

/** TIDAL's wait for a session ends by itself. */
const asksLogin = ({ status, banner }: { status: string; banner: string | null }) =>
  status === "needs_reauth" && banner !== null && banner !== TIDAL_SESSION_WAIT_MESSAGE;

/** The event comes once per lost login, and again only when something else is needed to repair it. */
export function startPushMessages(): void {
  appEvents.on(AppEvent.PROVIDER_AUTH_CHANGED, (event: ProviderAuthChangedEventPayload) => {
    if (!asksLogin(event) || !getConfigSection("notifications").enabled) return;
    const waiting = event.held > 0 ? `${count(event.held, "download")} waiting.` : "Downloads from this service are paused.";
    sendPushMessage({ title: event.banner!, message: waiting })
      .catch((error: Error) => console.warn(`[Notifications] Message not sent: ${error.message}`));
  });
}

const count = (total: number, noun: string) => `${total.toLocaleString("en-US")} ${noun}${total === 1 ? "" : "s"}`;

/** What the last seven days brought, or null when nothing happened. */
export function weeklySummary(): PushMessage | null {
  const added = db.prepare(`
    SELECT json_extract(history.data, '$.type') AS type, history.source_title AS title, artist.name AS artist
    FROM history_events history
    LEFT JOIN ArtistMetadata artist ON artist.id = history.artist_id OR artist.mbid = history.artist_id
    WHERE history.event_type = ? AND history.date >= datetime('now', '-7 days') AND json_valid(history.data)
    GROUP BY 1, COALESCE(CASE type WHEN 'album' THEN history.album_id ELSE history.media_id END, history.source_title)
    ORDER BY MAX(history.date) DESC
  `).all(HISTORY_EVENT_TYPES.DownloadImported) as Array<{ type: string; title: string; artist: string | null }>;
  const failed = db.prepare(`
    SELECT COUNT(DISTINCT ref_id) FROM commands
    WHERE status = 'failed' AND json_valid(payload) AND name IN (?, ?, ?) AND completed_at >= datetime('now', '-7 days')
  `).pluck().get(CommandNames.DownloadAlbum, CommandNames.DownloadTrack, CommandNames.DownloadVideo) as number;
  const waiting = listProviderAuthPublic().filter(asksLogin);

  const albums = added.filter(({ type }) => type === "album");
  const totals = [
    [albums.length, "album"],
    [added.filter(({ type }) => type === "track").length, "track"],
    [added.filter(({ type }) => type === "video").length, "video"],
  ].filter(([total]) => total).map(([total, noun]) => count(Number(total), String(noun)));
  const lines = [
    totals.length > 0 ? `Added: ${totals.join(", ")}.` : "",
    ...albums.slice(0, ALBUMS_NAMED).map(({ title, artist }) => (artist ? `${artist} – ${title}` : title)),
    albums.length > ALBUMS_NAMED ? `and ${albums.length - ALBUMS_NAMED} more` : "",
    failed > 0 ? `${count(failed, "download")} failed.` : "",
    ...waiting.map((provider) => `${provider.banner}${provider.held > 0 ? ` (${count(provider.held, "download")} waiting)` : ""}`),
  ].filter(Boolean);
  return lines.length > 0 ? { title: "This week in Discogenius", message: lines.join("\n") } : null;
}
