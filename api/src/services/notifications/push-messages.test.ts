import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("push-messages");

let db: typeof import("../../database.js").db;
let dbModule: typeof import("../../database.js");
let config: typeof import("../config/config.js");
let push: typeof import("./push-messages.js");
let auth: typeof import("../providers/provider-auth-state.js");
let history: typeof import("../commands/history-events.js");

let server: http.Server;
let url = "";
let answer = 200;
let received: Array<{ path: string; headers: http.IncomingHttpHeaders; body: any }> = [];

before(async () => {
  ({ db, dbModule } = await openActiveSchemaDb());
  config = await import("../config/config.js");
  push = await import("./push-messages.js");
  auth = await import("../providers/provider-auth-state.js");
  history = await import("../commands/history-events.js");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      received.push({ path: req.url!, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(answer).end();
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeActiveSchemaDb(dbModule, tempDir);
});

beforeEach(() => {
  received = [];
  answer = 200;
  config.updateConfig("notifications", { enabled: true, service: "ntfy", url: `${url}/music`, token: "" });
});

test("each service gets the message in its own form", async () => {
  const message = { title: "Björk – Début", message: "Two\nlines" };
  await push.sendPushMessage(message);
  config.updateConfig("notifications", { url: `${url}/behind/proxy/music`, token: "tk_1" });
  await push.sendPushMessage(message);
  config.updateConfig("notifications", { service: "gotify", url: `${url}/`, token: "app" });
  await push.sendPushMessage(message);
  config.updateConfig("notifications", { service: "apprise", url: `${url}/notify/key`, token: "" });
  await push.sendPushMessage(message);

  assert.deepEqual(received.map(({ path, body }) => ({ path, body })), [
    { path: "/", body: { topic: "music", ...message } },
    { path: "/behind/proxy", body: { topic: "music", ...message } },
    { path: "/message", body: { ...message, priority: 5 } },
    { path: "/notify/key", body: { title: message.title, body: message.message } },
  ]);
  assert.equal(received[0].headers.authorization, undefined);
  assert.equal(received[1].headers.authorization, "Bearer tk_1");
  assert.equal(received[2].headers["x-gotify-key"], "app");
});

test("a failure says what is wrong and never shows the topic or the token", async () => {
  config.updateConfig("notifications", { token: "tk_secret" });
  answer = 401;
  await assert.rejects(push.sendPushMessage({ title: "a", message: "b" }), { message: "the token was refused" });
  answer = 500;
  await assert.rejects(push.sendPushMessage({ title: "a", message: "b" }), { message: "the server answered 500" });
  config.updateConfig("notifications", { url });
  await assert.rejects(push.sendPushMessage({ title: "a", message: "b" }), { message: "the address has no topic" });
  for (const [address, reason] of [["secret-topic", /^the address is not valid$/], ["http://127.0.0.1:59999/secret-topic", /ECONNREFUSED/]] as const) {
    config.updateConfig("notifications", { url: address });
    await assert.rejects(push.sendPushMessage({ title: "a", message: "b" }), (error: Error) => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }
});

test("a lost login sends one message, but not while messages are off or when it repairs itself", async () => {
  const { TIDAL_SESSION_WAIT_MESSAGE } = await import("../providers/provider-auth-error.js");
  push.startPushMessages();
  const settled = () => new Promise((resolve) => setTimeout(resolve, 100));
  await auth.recordProviderAuthFailure("deezer", "ARL expired");
  await auth.recordProviderAuthFailure("deezer", "ARL expired");
  await settled();
  assert.equal(received.length, 1);
  assert.equal(received[0].body.title, auth.readProviderAuthPublic("deezer")!.banner);

  await auth.recordProviderAuthOk("deezer");
  config.updateConfig("notifications", { enabled: false });
  await auth.recordProviderAuthFailure("deezer", "ARL expired");
  await settled();
  assert.equal(received.length, 1);
  assert.match(push.weeklySummary()!.message, new RegExp(auth.readProviderAuthPublic("deezer")!.banner!));
  await auth.recordProviderAuthOk("deezer");

  config.updateConfig("notifications", { enabled: true });
  await auth.recordProviderAuthFailure("tidal", TIDAL_SESSION_WAIT_MESSAGE);
  await settled();
  assert.equal(received.length, 1);
  assert.equal(push.weeklySummary(), null);
  await auth.recordProviderAuthOk("tidal");
});

test("the weekly summary counts what was added in seven days, and is empty without news", () => {
  assert.equal(push.weeklySummary(), null);

  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-1', 'Bastille')").run();
  const artistId = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-1'").pluck().get() as number;
  const imported = (type: string, title: string, ids: { albumId?: string; mediaId?: string; artistId?: number | string }) =>
    history.recordHistoryEvent({ eventType: history.HISTORY_EVENT_TYPES.DownloadImported, sourceTitle: title, data: { type }, ...ids });
  const old = imported("album", "Too old", { albumId: "g-old", artistId });
  db.prepare("UPDATE history_events SET date = datetime('now', '-8 days') WHERE id = ?").run(old);
  imported("album", "Bad Blood", { albumId: "g-1", artistId });
  imported("album", "Bad Blood", { albumId: "g-1", artistId: "artist-1" });
  imported("track", "Pompeii", { albumId: "g-2", mediaId: "r-1", artistId });
  imported("track", "Icarus", { albumId: "g-2", mediaId: "r-2", artistId });
  imported("video", "Flaws", { mediaId: "v-1" });
  db.prepare(`INSERT INTO commands (name, ref_id, payload, status, completed_at)
    VALUES ('DownloadAlbum', 'x', '{}', 'failed', datetime('now')), ('DownloadAlbum', 'x', '{}', 'failed', datetime('now'))`).run();

  assert.deepEqual(push.weeklySummary(), {
    title: "This week in Discogenius",
    message: "Added: 1 album, 2 tracks, 1 video.\nBastille – Bad Blood\n1 download failed.",
  });
});

test("the weekly task sends the summary, fails when it cannot, and does nothing while messages are off", async () => {
  const { handleLowCouplingMaintenance } = await import("../commands/handlers/maintenance-handlers.js");
  const descriptions: Array<string | undefined> = [];
  const run = () => handleLowCouplingMaintenance({ id: 1, name: "SendWeeklySummary", payload: {} } as never, {
    updateCommandDescription: (_job: unknown, { description }: { description?: string }) => { descriptions.push(description); },
  } as never);
  await run();
  assert.equal(received[0].body.title, "This week in Discogenius");
  assert.deepEqual(descriptions, ["Weekly summary sent"]);
  answer = 500;
  await assert.rejects(run(), { message: "The message was not sent: the server answered 500" });
  config.updateConfig("notifications", { enabled: false });
  await run();
  assert.equal(descriptions.at(-1), "Nothing sent: notifications are off");
  assert.equal(received.length, 2);
});

test("the settings never return the token", async () => {
  config.updateConfig("notifications", { token: "tk_secret" });
  const express = (await import("express")).default;
  const app = express().use(express.json()).use("/config", (await import("../../routes/v1/config.js")).default);
  const api = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${(api.address() as { port: number }).port}/config/notifications`;
  const post = (path: string, body: unknown = {}) =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post("", { service: "pigeon", enabled: false })).status, 200);
    assert.deepEqual(await (await fetch(base)).json(), {
      enabled: false, service: "ntfy", url: `${url}/music`, token_configured: true,
    });
    assert.deepEqual(await (await post("/test")).json(), { error: null });
    answer = 403;
    assert.deepEqual(await (await post("/test")).json(), { error: "the token was refused" });
  } finally {
    await new Promise((resolve) => api.close(resolve));
  }
});
