import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { copyFileAtomicVerified, isMediaRewriteTemporaryName, mediaRewritePath, replaceMediaFile, rewriteMediaCopy, runMediaRewrite } from "./media-file-rewrite.js";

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
