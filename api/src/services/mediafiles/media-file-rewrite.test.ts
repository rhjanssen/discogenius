import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { copyFileAtomicVerified, isMediaRewriteTemporaryName, mediaRewritePath, replaceMediaFile, rewriteMediaCopy, runMediaRewrite, writeFileAtomic, writeFileSynced } from "./media-file-rewrite.js";

test("failed compatibility tag writes retain the original and remove only their working copy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-tag-copy-"));
  try {
    const original = path.join(root, "track.m4a");
    fs.writeFileSync(original, "original media");
    for (const throws of [false, true]) {
      const write = rewriteMediaCopy(original, async working => {
        assert.equal(fs.readFileSync(working, "utf8"), "original media");
        assert.equal(isMediaRewriteTemporaryName(path.basename(working)), true);
        fs.writeFileSync(working, "partial metadata");
        if (throws) throw new Error("writer failed");
        return false;
      });
      if (throws) await assert.rejects(write, /writer failed/);
      else assert.equal(await write, false);
      assert.equal(fs.readFileSync(original, "utf8"), "original media");
      assert.deepEqual(fs.readdirSync(root), ["track.m4a"]);
    }
    assert.equal(await rewriteMediaCopy(original, async working => {
      fs.writeFileSync(working, "complete metadata");
      return true;
    }), true);
    assert.equal(fs.readFileSync(original, "utf8"), "complete metadata");
    assert.deepEqual(fs.readdirSync(root), ["track.m4a"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("rewrite names exclude both owned protocols while retaining user hidden filenames", () => {
  for (const kind of ["tags", "rewrite"] as const) {
    const temporary = mediaRewritePath("/library/track.FLAC", kind);
    assert.equal(path.resolve(path.dirname(temporary)), path.resolve(path.dirname("/library/track.FLAC")));
    assert.equal(isMediaRewriteTemporaryName(path.basename(temporary)), true);
  }
  for (const name of [".hidden.flac", ".discogenius-tags-my-song.flac", "track.flac"])
    assert.equal(isMediaRewriteTemporaryName(name), false);
});

test("media replacement installs complete output and preserves the original on invalid output", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-rewrite-"));
  try {
    const original = path.join(root, "track.flac");
    const prepared = path.join(root, "prepared.flac");
    fs.writeFileSync(original, "original media");
    fs.writeFileSync(prepared, "");
    assert.throws(() => replaceMediaFile(original, prepared), /nonempty/);
    assert.equal(fs.readFileSync(original, "utf8"), "original media");
    fs.writeFileSync(prepared, "verified media");
    replaceMediaFile(original, prepared);
    assert.equal(fs.readFileSync(original, "utf8"), "verified media");
    assert.equal(fs.existsSync(prepared), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a timed-out writer has exited before cleanup and cannot overwrite the original later", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-rewrite-timeout-"));
  try {
    const originalPath = path.join(root, "track.flac");
    const temporaryPath = path.join(root, "prepared.flac");
    const pidPath = path.join(root, "writer.pid");
    fs.writeFileSync(originalPath, "original media");
    await assert.rejects(runMediaRewrite({ originalPath, temporaryPath,
      command: process.execPath,
      args: ["-e", "const fs=require('fs');fs.writeFileSync(process.argv[1],'partial');fs.writeFileSync(process.argv[2],String(process.pid));setInterval(()=>fs.appendFileSync(process.argv[1],'more'),10)", temporaryPath, pidPath],
      timeoutMs: 1000,
    }), /timed out/);
    assert.equal(fs.readFileSync(originalPath, "utf8"), "original media");
    assert.equal(fs.existsSync(temporaryPath), false);
    assert.ok(fs.existsSync(pidPath), "the test must actually start its writer");
    const pid = Number(fs.readFileSync(pidPath, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("successful and failed child writers use the same replacement lifecycle", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-rewrite-child-"));
  try {
    const originalPath = path.join(root, "track.flac");
    const temporaryPath = path.join(root, "prepared.flac");
    fs.writeFileSync(originalPath, "original media");
    const options = { originalPath, temporaryPath, command: process.execPath,
      args: ["-e", "require('fs').writeFileSync(process.argv[1],'new media');process.exit(Number(process.argv[2]))", temporaryPath, "7"] };
    await assert.rejects(runMediaRewrite(options), /code 7/);
    assert.equal(fs.readFileSync(originalPath, "utf8"), "original media");
    options.args[options.args.length - 1] = "0";
    await runMediaRewrite(options);
    assert.equal(fs.readFileSync(originalPath, "utf8"), "new media");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("copyFileAtomicVerified replaces atomically and preserves destination on failure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-atomic-copy-"));
  try {
    const source = path.join(root, "source.flac");
    const dest = path.join(root, "dest.flac");
    fs.writeFileSync(dest, "existing library file");

    assert.throws(() => copyFileAtomicVerified(path.join(root, "missing.flac"), dest));
    assert.equal(fs.readFileSync(dest, "utf8"), "existing library file");
    assert.deepEqual(fs.readdirSync(root), ["dest.flac"]);

    fs.writeFileSync(source, "upgraded library file");
    copyFileAtomicVerified(source, dest);
    assert.equal(fs.readFileSync(dest, "utf8"), "upgraded library file");
    assert.deepEqual(fs.readdirSync(root).sort(), ["dest.flac", "source.flac"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeFileAtomic fsyncs before rename, preserves original on mid-write/rename failure, and cleans up temps", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-write-atomic-"));
  const target = path.join(root, "nested", "album.nfo");
  const originalWriteSync = fs.writeSync;
  const originalFsyncSync = fs.fsyncSync;
  const originalRenameSync = fs.renameSync;
  try {
    const events: string[] = [];
    fs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
      events.push("write");
      return originalWriteSync(fd, buffer, offset as number, length as number, position as number | null);
    }) as typeof fs.writeSync;
    fs.fsyncSync = ((fd: number) => {
      events.push("fsync");
      return originalFsyncSync(fd);
    }) as typeof fs.fsyncSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      events.push("rename");
      assert.equal(isMediaRewriteTemporaryName(path.basename(String(from))), true);
      return originalRenameSync(from, to);
    }) as typeof fs.renameSync;

    writeFileAtomic(target, "initial content\n");
    assert.equal(fs.readFileSync(target, "utf8"), "initial content\n");
    assert.deepEqual(events.slice(0, 3), ["write", "fsync", "rename"]);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["album.nfo"]);

    // Mid-write failure after partial chunk leaves original intact and removes temp file.
    fs.renameSync = originalRenameSync;
    fs.fsyncSync = originalFsyncSync;
    let calls = 0;
    fs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
      calls += 1;
      if (calls === 1) {
        return originalWriteSync(fd, buffer, offset as number, Math.min(4, length ?? 0), position as number | null);
      }
      const err = Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
      throw err;
    }) as typeof fs.writeSync;

    assert.throws(() => writeFileAtomic(target, "replacement payload"), /ENOSPC/);
    assert.equal(fs.readFileSync(target, "utf8"), "initial content\n");
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["album.nfo"]);

    // Rename failure also leaves original intact and removes temp file.
    fs.writeSync = originalWriteSync;
    fs.renameSync = (() => {
      throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
    }) as typeof fs.renameSync;

    assert.throws(() => writeFileAtomic(target, "another payload"), /EIO/);
    assert.equal(fs.readFileSync(target, "utf8"), "initial content\n");
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["album.nfo"]);

    // Short-write returning 0 aborts and cleans up temp file.
    fs.renameSync = originalRenameSync;
    const temp = path.join(path.dirname(target), "synced.tmp");
    fs.writeSync = (() => 0) as unknown as typeof fs.writeSync;
    assert.throws(() => writeFileSynced(temp, Buffer.from("abc")), /Short write/);
    assert.equal(fs.existsSync(temp), false);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["album.nfo"]);
  } finally {
    fs.writeSync = originalWriteSync;
    fs.fsyncSync = originalFsyncSync;
    fs.renameSync = originalRenameSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("replaceMediaFile replaces a read-only file without EACCES on POSIX", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-rewrite-ro-"));
  try {
    const original = path.join(root, "track.flac");
    const prepared = path.join(root, "prepared.flac");
    fs.writeFileSync(original, "original media", { mode: 0o444 });
    fs.writeFileSync(prepared, "updated media", { mode: 0o644 });
    replaceMediaFile(original, prepared);
    assert.equal(fs.readFileSync(original, "utf8"), "updated media");
    assert.equal(fs.statSync(original).mode & 0o777, 0o444);
    assert.equal(fs.existsSync(prepared), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
