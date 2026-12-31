import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseProviderFilenameToken, readFoldersAhead } from "./path-utils.js";

test("each folder is listed once before its files are checked, a few at a time, and a missing one is no error", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "folders-ahead-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const albums = Array.from({ length: 20 }, (_, index) => path.join(root, `Album ${index}`));
  for (const album of albums) fs.mkdirSync(album);
  const listed: string[] = [];
  let running = 0;
  let most = 0;
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", async (folder: string) => {
    listed.push(folder);
    most = Math.max(most, ++running);
    try {
      return await readdir(folder);
    } finally {
      running -= 1;
    }
  });

  await readFoldersAhead([...albums, path.join(root, "gone")].flatMap((album) => [1, 2].map((track) => path.join(album, `${track}.flac`))));

  assert.deepEqual(listed.sort(), [...albums, path.join(root, "gone")].sort());
  assert.ok(most > 1 && most <= 8, `${most} at a time`);
});

test("parseProviderFilenameToken reads Discogenius {PROVIDER-id} filename tokens", () => {
  assert.deepEqual(
    parseProviderFilenameToken("Flaws (live at Abbey Road)-video {TIDAL-25701976}"),
    { provider: "tidal", providerId: "25701976" },
  );
  assert.deepEqual(
    parseProviderFilenameToken("Pompeii-live {TIDAL-93155190}"),
    { provider: "tidal", providerId: "93155190" },
  );
  assert.equal(parseProviderFilenameToken("01 - Living-video"), null);
  assert.equal(parseProviderFilenameToken("101 - Pompeii MMXXIII"), null);
});
