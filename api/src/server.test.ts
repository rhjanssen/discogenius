import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-server-"));
let port: number;
let server: ReturnType<typeof spawn>;
let output = "";

before(async () => {
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  port = (free.address() as AddressInfo).port;
  free.close();
  await once(free, "close");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DISCOGENIUS_CONFIG_DIR: dir,
    DB_PATH: path.join(dir, "discogenius.db"),
    DOWNLOAD_PATH: path.join(dir, "downloads"),
    MUSIC_PATH: path.join(dir, "music"),
    PORT: String(port),
    DISCOGENIUS_DISABLE_DOWNLOADS: "1",
    DISCOGENIUS_DISABLE_MONITORING: "1",
    DISCOGENIUS_DISABLE_SCHEDULER: "1",
    DISCOGENIUS_DISABLE_UPDATE_CHECK: "1",
  };
  delete env.DISCOGENIUS_BIND_IP;
  server = spawn(process.execPath, ["--import", "tsx", "index.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), env, stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [server.stdout!, server.stderr!]) stream.on("data", (chunk) => { output += chunk; });
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (server.exitCode !== null) break;
    if (await fetch(`http://127.0.0.1:${port}/ping`).then(({ ok }) => ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The server did not start:\n${output.slice(-2_000)}`);
});

after(async () => {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL");
    await once(server, "exit");
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("without a chosen address the server answers on this machine only", { skip: process.platform === "darwin" && "macOS has no 127.0.0.2" }, async () => {
  // 127.0.0.2 reaches a server that listens on every address, and not one on 127.0.0.1.
  await assert.rejects(fetch(`http://127.0.0.2:${port}/ping`));
});

test("the public health page names no accounts and no errors", async () => {
  const db = new Database(path.join(dir, "discogenius.db"));
  db.prepare(`
    INSERT INTO ProviderAuthState (provider, status, last_error, account_label) VALUES ('tidal', 'needs_reauth', 'token of someone expired', 'someone@example.test')
    ON CONFLICT(provider) DO UPDATE SET status = excluded.status, last_error = excluded.last_error, account_label = excluded.account_label
  `).run();
  db.close();
  const body = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { status: string; providerAuth: object[] };
  assert.equal(body.status, "ok");
  assert.deepEqual(body.providerAuth.find((entry) => (entry as { provider: string }).provider === "tidal"), { provider: "tidal", status: "needs_reauth" });
  assert.doesNotMatch(JSON.stringify(body), /someone/);
});

test("a stop request ends the server cleanly, also while a page is listening for events", { skip: process.platform === "win32" && "Windows has no SIGTERM" }, async () => {
  const events = await fetch(`http://127.0.0.1:${port}/api/v1/events`);
  assert.equal(events.status, 200);
  void events.text().catch(() => undefined);
  server.kill("SIGTERM");
  const [code] = await once(server, "exit");
  assert.equal(code, 0, output.slice(-1_000));
});
