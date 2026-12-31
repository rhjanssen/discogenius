import fs from "node:fs";
import path from "node:path";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { withMediaFileLock } from "./media-file-lock.js";

/** Long enough for a multi-hour recording at low priority; only a hung encoder reaches it. */
export const TRANSCODE_TIMEOUT_MS = 60 * 60_000;
/** Nothing still works on a temporary file or empty folder this old. */
export const ABANDONED_AGE_MS = 24 * 60 * 60_000;

export function mediaRewritePath(originalPath: string, kind: "tags" | "rewrite" = "rewrite"): string {
  return path.join(path.dirname(originalPath), `.discogenius-${kind}-${randomUUID()}${path.extname(originalPath)}`);
}

/** Only exclude files owned by our rewrite protocol, not arbitrary hidden music. */
export function isMediaRewriteTemporaryName(name: string): boolean {
  return /^\.discogenius-(?:tags|rewrite|cleanup)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[^/\\]+$/i.test(name)
    || /^\.discogenius-tag-undo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:bin|json)$/i.test(name);
}

function isRewriteWorkingCopy(name: string): boolean {
  return /^\.discogenius-(?:tags|rewrite)-/.test(name) && isMediaRewriteTemporaryName(name);
}

/** Delete a working copy in the library that no rewrite can still be using. */
export function removeAbandonedRewrite(filePath: string): boolean {
  if (!isRewriteWorkingCopy(path.basename(filePath))) return false;
  if (Date.now() - fs.lstatSync(filePath).mtimeMs < ABANDONED_AGE_MS) return false;
  fs.rmSync(filePath, { force: true });
  return true;
}

/**
 * Delete tag and rewrite copies that a killed process left behind. Only for a
 * folder that a single job owns, where no other rewrite can be running.
 */
export function removeInterruptedRewrites(directory: string): number {
  const leftovers = fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && isRewriteWorkingCopy(entry.name));
  for (const entry of leftovers) fs.rmSync(path.join(entry.parentPath, entry.name), { force: true });
  return leftovers.length;
}

/** Make a directory entry durable. Some platforms reject directory fsync. */
export function fsyncDirectory(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EPERM" && code !== "EBADF") throw error;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

export async function rewriteMediaCopy(
  originalPath: string, mutate: (workingPath: string) => Promise<boolean>,
): Promise<boolean> {
  return withMediaFileLock(originalPath, () => rewriteMediaCopyUnlocked(originalPath, mutate));
}

async function rewriteMediaCopyUnlocked(
  originalPath: string,
  mutate: (workingPath: string) => Promise<boolean>,
): Promise<boolean> {
  const workingPath = mediaRewritePath(originalPath, "tags");
  try {
    await fs.promises.copyFile(originalPath, workingPath, fs.constants.COPYFILE_EXCL);
    if (!await mutate(workingPath)) return false;
    replaceMediaFile(originalPath, workingPath);
    return true;
  } finally {
    await fs.promises.rm(workingPath, { force: true });
  }
}

export function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Exclusively create filePath, write all bytes, and fsync; removes filePath on failure. */
export function writeFileSynced(filePath: string, bytes: Uint8Array, mode = 0o666): void {
  try {
    const fd = fs.openSync(filePath, "wx", mode);
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
        if (written <= 0) {
          throw new Error("Short write while flushing atomic temporary file");
        }
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    fs.rmSync(filePath, { force: true });
    throw error;
  }
}

/**
 * Atomically write content to outputPath via a sibling temporary file matching
 * isMediaRewriteTemporaryName, fsyncing both file and parent directory. On any
 * failure before rename completes, the temporary file is removed and the
 * existing outputPath remains intact. Preserves existing file mode when
 * overwriting a regular file unless options.mode is provided.
 */
export function writeFileAtomic(
  outputPath: string,
  content: string | Uint8Array,
  options?: { encoding?: BufferEncoding; mode?: number },
): void {
  const dir = path.dirname(outputPath);
  fs.mkdirSync(dir, { recursive: true });
  let targetMode = options?.mode;
  if (targetMode === undefined) {
    try {
      const existing = fs.statSync(outputPath);
      if (existing.isFile()) targetMode = existing.mode;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const bytes = typeof content === "string"
    ? Buffer.from(content, options?.encoding ?? "utf8")
    : content;
  const tempPath = mediaRewritePath(outputPath, "rewrite");
  let committed = false;
  try {
    writeFileSynced(tempPath, bytes, 0o666);
    if (targetMode !== undefined) {
      fs.chmodSync(tempPath, targetMode);
    }
    fs.renameSync(tempPath, outputPath);
    committed = true;
    fsyncDirectory(dir);
  } finally {
    if (!committed) fs.rmSync(tempPath, { force: true });
  }
}

/**
 * Atomically copy a file to destinationPath via a sibling temporary file
 * matching isMediaRewriteTemporaryName, verifying byte size and fsyncing
 * before renameSync. Existing destinationPath contents stay intact on failure.
 */
export function copyFileAtomicVerified(sourcePath: string, destinationPath: string): void {
  const destDir = path.dirname(destinationPath);
  fs.mkdirSync(destDir, { recursive: true });
  const sourceStat = fs.statSync(sourcePath);
  const tempPath = mediaRewritePath(destinationPath, "rewrite");
  try {
    fs.copyFileSync(sourcePath, tempPath, fs.constants.COPYFILE_EXCL);
    const tempStat = fs.statSync(tempPath);
    if (tempStat.size !== sourceStat.size) {
      throw new Error(
        `Cross-device copy size mismatch for ${destinationPath}: expected ${sourceStat.size}, got ${tempStat.size}`,
      );
    }
    fsyncFile(tempPath);
    fs.renameSync(tempPath, destinationPath);
    fsyncDirectory(destDir);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/** Replace in one filesystem rename. A failed replacement leaves the original
 * name and contents intact; never unlink it or move it out of the way first.
 * The folder is not synced: after a power cut the name holds the old file or
 * the new one, both whole, and a hard disk needs a tenth of a second for it. */
export function replaceMediaFile(originalPath: string, preparedPath: string): void {
  const original = path.resolve(originalPath);
  const prepared = path.resolve(preparedPath);
  if (original === prepared || path.dirname(original) !== path.dirname(prepared)) {
    throw new Error("A media replacement must be a separate file in the original directory");
  }
  const source = fs.statSync(original);
  const replacement = fs.statSync(prepared);
  if (!source.isFile() || !replacement.isFile() || replacement.size === 0) {
    throw new Error("Media replacement requires an existing original and a nonempty prepared file");
  }
  fsyncFile(prepared);
  fs.chmodSync(prepared, source.mode);
  fs.renameSync(prepared, original);
  libraryFoldersChanged(path.dirname(original));
}

/** Wait for the child to close before deleting temporary output or releasing
 * the file to another operation. A timeout never installs partial output. */
export async function runMediaRewrite(options: {
  originalPath: string;
  temporaryPath: string;
  command: string;
  args: string[];
  timeoutMs?: number;
}): Promise<void> {
  return withMediaFileLock(options.originalPath, () => runMediaRewriteUnlocked(options));
}

async function runMediaRewriteUnlocked(options: Parameters<typeof runMediaRewrite>[0]): Promise<void> {
  const original = path.resolve(options.originalPath);
  const temporary = path.resolve(options.temporaryPath);
  if (original === temporary || path.dirname(original) !== path.dirname(temporary)) {
    throw new Error("Temporary media output must be a separate file in the original directory");
  }
  if (fs.existsSync(temporary)) throw new Error("Temporary media output already exists");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(options.command, options.args, {
        stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      });
      let timedOut = false;
      let launchError: Error | undefined;
      let stderr = "";
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs ?? 30_000);
      timer.unref();
      child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
      child.on("error", error => { launchError = error; });
      child.on("close", code => {
        clearTimeout(timer);
        if (timedOut) reject(new Error("Media rewrite timed out; original file retained"));
        else if (launchError) reject(launchError);
        else if (code !== 0) reject(new Error(stderr.trim() || `Media rewrite exited with code ${code}`));
        else resolve();
      });
    });
    replaceMediaFile(options.originalPath, options.temporaryPath);
  } finally {
    fs.rmSync(options.temporaryPath, { force: true });
  }
}
