import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Server } from "node:http";

const routesDir = path.dirname(fileURLToPath(import.meta.url));
const SYNC_FS_CALL = /\bfs\.(?:exists|readFile|writeFile|stat|lstat|readdir|mkdir|rm|unlink|copyFile|rename|access)Sync\s*\(/;

function collectRouteFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectRouteFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

test("no route file under api/src/routes performs synchronous fs.*Sync I/O", () => {
  const violations: string[] = [];
  for (const file of collectRouteFiles(routesDir)) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (SYNC_FS_CALL.test(lines[i])) {
        violations.push(`${path.relative(routesDir, file)}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Found synchronous fs.*Sync calls in routes:\n${violations.join("\n")}`);
});

test("search route delegates local SQLite queries through runRead instead of direct db.prepare", () => {
  const source = fs.readFileSync(path.join(routesDir, "search.ts"), "utf8");
  assert.equal(/\bdb\.prepare\s*\(/.test(source), false, "search.ts must not call db.prepare directly on the HTTP thread");
  assert.match(source, /runRead\(\s*"localSearch"/);
  assert.match(source, /runRead\(\s*"remoteSearchLocalStatus"/);
});

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-library-files-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.library-files-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let server: Server;
let baseUrl: string;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();
  const libraryFilesRouter = (await import("./library-files.js")).default;
  const app = express();
  app.use("/api/library-files", libraryFilesRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test server did not bind a TCP port");
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("GET /api/library-files/content reads text sidecars asynchronously and returns 404 when missing on disk", async () => {
  const root = path.join(tempDir, "music");
  const nfoPath = path.join(root, "Artist", "artist.nfo");
  fs.mkdirSync(path.dirname(nfoPath), { recursive: true });
  fs.writeFileSync(nfoPath, "<artist><name>Async</name></artist>", "utf8");
  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (artist_id, relative_path, file_path, library_root, extension, type, file_type)
    VALUES ('artist-1', 'Artist/artist.nfo', ?, ?, 'nfo', 'ArtistMetadata', 'nfo')
  `).run(nfoPath, root);

  const ok = await fetch(`${baseUrl}/api/library-files/content?path=${encodeURIComponent(nfoPath)}`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "<artist><name>Async</name></artist>");

  fs.rmSync(nfoPath);
  const missing = await fetch(`${baseUrl}/api/library-files/content?path=${encodeURIComponent(nfoPath)}`);
  assert.equal(missing.status, 404);
});
