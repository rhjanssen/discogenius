import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import {
  classifyLyricsForSidecar,
  findAdjacentLyricSidecar,
  isSynchronizedLyricContent,
} from "./lyric-sidecar.js";
import { applyLyricSidecar } from "./lyrics-resolver.js";
import { isMediaRewriteTemporaryName } from "../../mediafiles/media-file-rewrite.js";

const tempPaths: string[] = [];

afterEach(() => {
  for (const tempPath of tempPaths.splice(0)) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

test("lyric sidecars use LRC only for valid synchronized content", () => {
  assert.equal(isSynchronizedLyricContent("[01:02.34]Timed line"), true);
  assert.equal(isSynchronizedLyricContent("[01:99.34]Not a valid timestamp"), false);
  assert.equal(isSynchronizedLyricContent("[ar:Bastille]\nPlain line"), false);

  assert.deepEqual(classifyLyricsForSidecar({
    subtitles: "[00:03.20]Timed line",
    text: "Plain line",
  }), {
    content: "[00:03.20]Timed line",
    extension: ".lrc",
    synchronized: true,
    text: "Plain line",
    subtitles: "[00:03.20]Timed line",
  });

  assert.deepEqual(classifyLyricsForSidecar({
    subtitles: "Timestamp-free provider subtitle",
    text: "Plain provider lyric",
  }), {
    content: "Plain provider lyric",
    extension: ".txt",
    synchronized: false,
    text: "Plain provider lyric",
    subtitles: "",
  });
});

test("adjacent discovery normalizes a legacy timestamp-free LRC to plain text", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-plain-lyric-"));
  tempPaths.push(tempDir);
  const mediaPath = path.join(tempDir, "01 - Pompeii.flac");
  const legacyPath = path.join(tempDir, "01 - Pompeii.lrc");
  const plainPath = path.join(tempDir, "01 - Pompeii.txt");
  fs.writeFileSync(legacyPath, "How am I gonna be an optimist about this?\n", "utf8");

  const sidecar = findAdjacentLyricSidecar(mediaPath, { normalizeExtension: true });

  assert.equal(sidecar?.filePath, plainPath);
  assert.equal(sidecar?.synchronized, false);
  assert.equal(sidecar?.text, "How am I gonna be an optimist about this?");
  assert.equal(sidecar?.subtitles, "");
  assert.equal(fs.existsSync(legacyPath), false);
  assert.equal(fs.readFileSync(plainPath, "utf8"), "How am I gonna be an optimist about this?\n");
});

test("applyLyricSidecar writes atomically and preserves existing sidecars on mid-write failure", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-atomic-lyric-"));
  tempPaths.push(tempDir);
  const mediaPath = path.join(tempDir, "01 - Pompeii.flac");
  const plainPath = path.join(tempDir, "01 - Pompeii.txt");
  const syncedPath = path.join(tempDir, "01 - Pompeii.lrc");
  const originalPlain = "Original plain lyric\n";
  fs.writeFileSync(plainPath, originalPlain, "utf8");

  const sidecar = findAdjacentLyricSidecar(mediaPath);
  assert.ok(sidecar);
  const synced = classifyLyricsForSidecar({ subtitles: "[00:01.00]Synced lyric line" });
  assert.ok(synced);

  const originalWriteSync = fs.writeSync;
  const originalRenameSync = fs.renameSync;
  try {
    let sawAtomicRename = false;
    fs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
      originalWriteSync(fd, buffer, offset as number, Math.min(4, length ?? 0), position as number | null);
      throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
    }) as unknown as typeof fs.writeSync;
    assert.throws(
      () => applyLyricSidecar(mediaPath, { lyrics: synced, sidecar, embedded: null }, true),
      /ENOSPC/,
    );
    assert.equal(fs.readFileSync(plainPath, "utf8"), originalPlain);
    assert.equal(fs.existsSync(syncedPath), false);
    assert.deepEqual(fs.readdirSync(tempDir), ["01 - Pompeii.txt"]);

    fs.writeSync = originalWriteSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      sawAtomicRename = isMediaRewriteTemporaryName(path.basename(String(from)))
        && path.resolve(String(to)) === path.resolve(syncedPath);
      return originalRenameSync(from, to);
    }) as typeof fs.renameSync;
    const change = applyLyricSidecar(mediaPath, { lyrics: synced, sidecar, embedded: null }, true);
    assert.equal(sawAtomicRename, true);
    assert.equal(change.written, true);
    assert.equal(change.path, syncedPath);
    assert.deepEqual(change.removed, [plainPath]);
    assert.equal(fs.existsSync(plainPath), false);
    assert.equal(fs.readFileSync(syncedPath, "utf8"), "[00:01.00]Synced lyric line\n");
    assert.deepEqual(fs.readdirSync(tempDir), ["01 - Pompeii.lrc"]);
  } finally {
    fs.writeSync = originalWriteSync;
    fs.renameSync = originalRenameSync;
  }
});
