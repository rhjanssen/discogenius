import fs from "fs";
import path from "path";
import pLimit from "p-limit";

const FOLDERS_READ_AT_ONCE = 8;

const caseSensitivityCache = new Map<string, boolean>();
const caseSensitivityOverrides = new Map<string, boolean>();

export function setCaseSensitivityOverride(folderPath: string, isInsensitive: boolean | null): void {
    const resolved = path.resolve(folderPath);
    if (isInsensitive === null) {
        caseSensitivityOverrides.delete(resolved);
    } else {
        caseSensitivityOverrides.set(resolved, isInsensitive);
    }
}

export function clearCaseSensitivityCache(): void {
    caseSensitivityCache.clear();
    caseSensitivityOverrides.clear();
}

function swapAsciiCase(str: string): string {
    let result = "";
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            result += str[i].toLowerCase();
        } else if (code >= 97 && code <= 122) {
            result += str[i].toUpperCase();
        } else {
            result += str[i];
        }
    }
    return result;
}

export function isCaseInsensitivePath(targetPath: string | null | undefined): boolean {
    if (!targetPath) return process.platform === "win32" || process.platform === "darwin";

    const resolved = path.resolve(String(targetPath));

    for (const [overridePath, isInsensitive] of caseSensitivityOverrides) {
        const cmpResolved = isInsensitive ? resolved.toLowerCase() : resolved;
        const cmpOverride = isInsensitive ? overridePath.toLowerCase() : overridePath;
        if (cmpResolved === cmpOverride || cmpResolved.startsWith(`${cmpOverride}${path.sep}`) || cmpResolved.startsWith(`${cmpOverride}/`)) {
            return isInsensitive;
        }
    }

    if (process.platform === "win32") {
        return true;
    }

    if (caseSensitivityCache.has(resolved)) {
        return caseSensitivityCache.get(resolved)!;
    }
    const directParent = path.dirname(resolved);
    if (directParent !== resolved && caseSensitivityCache.has(directParent)) {
        return caseSensitivityCache.get(directParent)!;
    }

    // Find nearest existing directory
    let current = resolved;
    while (current && !fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
        if (caseSensitivityCache.has(current)) {
            return caseSensitivityCache.get(current)!;
        }
    }

    if (!current || !fs.existsSync(current)) {
        return process.platform === "darwin";
    }

    try {
        const stat = fs.statSync(current);
        const dir = stat.isDirectory() ? current : path.dirname(current);

        if (caseSensitivityCache.has(dir)) {
            return caseSensitivityCache.get(dir)!;
        }

        let isInsensitive = false;
        let probed = true;
        const entries = fs.readdirSync(dir);
        const entryWithLetter = entries.find((e) => /[a-zA-Z]/.test(e));
        if (entryWithLetter) {
            const swapped = swapAsciiCase(entryWithLetter);
            if (entries.includes(swapped)) {
                isInsensitive = false;
            } else {
                isInsensitive = fs.existsSync(path.join(dir, swapped));
            }
        } else {
            const stamp = Date.now();
            const probeName = `.case_probe_${process.pid}_${stamp}`;
            const probeSwapped = `.CASE_PROBE_${process.pid}_${stamp}`;
            const probePath = path.join(dir, probeName);
            try {
                fs.mkdirSync(probePath);
                try {
                    isInsensitive = fs.existsSync(path.join(dir, probeSwapped));
                } finally {
                    try { fs.rmdirSync(probePath); } catch { /* ignore cleanup error */ }
                }
            } catch {
                probed = false;
                isInsensitive = process.platform === "darwin";
            }
        }

        if (probed) {
            caseSensitivityCache.set(dir, isInsensitive);
        }
        return isInsensitive;
    } catch {
        return process.platform === "darwin";
    }
}

async function asyncPathExists(targetPath: string): Promise<boolean> {
    try {
        await fs.promises.access(targetPath);
        return true;
    } catch {
        return false;
    }
}

/**
 * List the folders of files that are about to be checked one by one. ZFS reads the facts of all files in a folder
 * along with their names, and a hard disk orders requests that wait together. On a busy pool a check took 19 ms per
 * file after this and 124 ms without.
 */
export async function readFoldersAhead(filePaths: Iterable<string>): Promise<void> {
    const limit = pLimit(FOLDERS_READ_AT_ONCE);
    const folders = new Set(Array.from(filePaths, (filePath) => path.dirname(filePath)));
    // A folder that is gone or closed is for the check itself to report.
    await Promise.all(Array.from(folders, (folder) => limit(() => fs.promises.readdir(folder).catch(() => []))));
}

/**
 * Populate `caseSensitivityCache` asynchronously via `fs.promises` before entering
 * a SQLite write gate so `normalizeComparablePath` / `normalizeResolvedPath` on
 * Linux never perform synchronous `existsSync`/`statSync`/`readdirSync` probes
 * while holding the global writer mutex.
 */
export async function warmCaseSensitivityCache(paths: Iterable<string | null | undefined>): Promise<void> {
    if (process.platform === "win32") return;
    for (const targetPath of paths) {
        if (!targetPath) continue;
        const resolved = path.resolve(String(targetPath));
        if (caseSensitivityCache.has(resolved)) continue;
        const directParent = path.dirname(resolved);
        if (directParent !== resolved && caseSensitivityCache.has(directParent)) continue;

        let current = resolved;
        let cachedValue: boolean | undefined;
        while (current && !(await asyncPathExists(current))) {
            const parent = path.dirname(current);
            if (parent === current) break;
            current = parent;
            if (caseSensitivityCache.has(current)) {
                cachedValue = caseSensitivityCache.get(current)!;
                break;
            }
        }
        if (cachedValue !== undefined) {
            if (current !== resolved) caseSensitivityCache.set(resolved, cachedValue);
            continue;
        }
        if (!current) continue;

        try {
            const stat = await fs.promises.stat(current);
            const dir = stat.isDirectory() ? current : path.dirname(current);
            if (caseSensitivityCache.has(dir)) {
                if (current !== resolved) caseSensitivityCache.set(resolved, caseSensitivityCache.get(dir)!);
                continue;
            }

            let isInsensitive = false;
            let probed = true;
            const entries = await fs.promises.readdir(dir);
            const entryWithLetter = entries.find((e) => /[a-zA-Z]/.test(e));
            if (entryWithLetter) {
                const swapped = swapAsciiCase(entryWithLetter);
                if (entries.includes(swapped)) {
                    isInsensitive = false;
                } else {
                    isInsensitive = await asyncPathExists(path.join(dir, swapped));
                }
            } else {
                const stamp = Date.now();
                const probeName = `.case_probe_${process.pid}_${stamp}`;
                const probeSwapped = `.CASE_PROBE_${process.pid}_${stamp}`;
                const probePath = path.join(dir, probeName);
                try {
                    await fs.promises.mkdir(probePath);
                    try {
                        isInsensitive = await asyncPathExists(path.join(dir, probeSwapped));
                    } finally {
                        try { await fs.promises.rmdir(probePath); } catch { /* ignore cleanup error */ }
                    }
                } catch {
                    probed = false;
                    isInsensitive = process.platform === "darwin";
                }
            }

            if (probed) {
                caseSensitivityCache.set(dir, isInsensitive);
                if (current !== resolved) caseSensitivityCache.set(resolved, isInsensitive);
            }
        } catch {
            // Fall back to default platform behavior on unreadable paths.
        }
    }
}

/** Case-insensitive mounts report the destination as occupied when it is this
 * same file. A direct rename cannot change only the case, so callers hop
 * through a temporary name. Different files are never accepted here. */
export function pathsDifferOnlyByCase(left: string, right: string): boolean {
    const source = path.resolve(left).split(path.sep);
    const expected = path.resolve(right).split(path.sep);
    if (source.length !== expected.length || source.length === 0) return false;
    let differs = false;
    for (let index = 0; index < source.length; index++) {
        if (source[index] === expected[index]) continue;
        if (source[index].toLowerCase() !== expected[index].toLowerCase()) return false;
        differs = true;
    }
    return differs;
}

export function sameDirectoryEntry(left: string, right: string): boolean {
    try {
        const source = fs.lstatSync(left, { bigint: true });
        const expected = fs.lstatSync(right, { bigint: true });
        return source.dev === expected.dev && source.ino === expected.ino;
    } catch {
        return false;
    }
}

export function renameToCanonicalCase(source: string, expected: string): void {
    if (!pathsDifferOnlyByCase(source, expected) || !sameDirectoryEntry(source, expected)) {
        throw new Error("Case rename requires the same file under a different case");
    }
    const fromParts = path.resolve(source).split(path.sep);
    const toParts = path.resolve(expected).split(path.sep);
    const current = fromParts.slice();
    for (let index = 1; index < current.length; index++) {
        if (current[index] === toParts[index]) continue;
        // A bare "C:" means the current directory on that drive, not its root.
        const parent = index === 1 ? `${current[0]}${path.sep}` : current.slice(0, index).join(path.sep);
        try {
            const diskEntries = fs.readdirSync(parent);
            if (diskEntries.includes(toParts[index])) {
                current[index] = toParts[index];
                continue;
            }
        } catch {
            // Proceed with rename if readdir fails
        }
        const from = current.slice(0, index + 1).join(path.sep);
        const temporary = path.join(parent, `.discogenius-case-${process.pid}-${index}`);
        if (fs.existsSync(temporary)) throw new Error(`Case rename temporary path is occupied: ${temporary}`);
        fs.renameSync(from, temporary);
        try {
            fs.renameSync(temporary, path.join(parent, toParts[index]));
        } catch (error) {
            try { fs.renameSync(temporary, from); } catch { /* the original error is the one to surface */ }
            throw error;
        }
        current[index] = toParts[index];
    }
}

export function normalizeComparablePath(inputPath: string | null | undefined, caseInsensitive?: boolean): string {
    const normalized = String(inputPath || "")
        .replace(/[\\/]+/g, "/")
        .replace(/\/+$/, "");
    const insensitive = caseInsensitive ?? (process.platform === "win32");
    return insensitive ? normalized.toLowerCase() : normalized;
}

/** The spellings one visible name can have in a stored path. */
export function unicodeSpellings(filePath: string): string[] {
    return [...new Set([filePath, filePath.normalize("NFC"), filePath.normalize("NFD")])];
}

export function normalizeResolvedPath(inputPath: string | null | undefined, caseInsensitive?: boolean): string {
    // Shares and macOS can list a stored "é" as "e" plus an accent.
    const resolved = path.resolve(String(inputPath || "")).normalize("NFC");
    const insensitive = caseInsensitive ?? (process.platform === "win32" || isCaseInsensitivePath(resolved));
    return insensitive ? resolved.toLowerCase() : resolved;
}

/**
 * True when a candidate path is the root itself or one of its descendants.
 *
 * `startsWith(root)` is not sufficient (`/music-other` is not inside `/music`),
 * and comparing unresolved paths permits `..` to escape. Keep this helper at
 * the persistence boundary so every TrackFiles/sidecar writer applies the same
 * platform-aware containment rule.
 */
export function resolvedPathIsInsideRoot(
    candidatePath: string | null | undefined,
    rootPath: string | null | undefined,
): boolean {
    if (!String(candidatePath || "").trim() || !String(rootPath || "").trim()) {
        return false;
    }

    const candidate = normalizeResolvedPath(candidatePath);
    const root = normalizeResolvedPath(rootPath);
    const relative = path.relative(root, candidate);
    return relative === "" || (
        relative !== ".."
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative)
    );
}

/**
 * SQL that puts a stored path column into the same shape as
 * `normalizeComparablePath`.
 *
 * Path columns are written with the platform separator — `Artist\Album\x.flac`
 * on Windows — while every comparison value in the codebase is normalized to
 * forward slashes first. Comparing one against the other silently matches
 * nothing on Windows: a folder-level `cover.jpg` looked unowned, so a scoped
 * deletion released extras it did not own. Both sides must be normalized, and
 * this is the one place that says how.
 *
 * `LOWER()` mirrors the platform-dependent lowercasing in
 * `normalizeComparablePath`. Both it and SQLite's `LIKE` fold ASCII only, so a
 * caller that needs exactness still confirms the match in JS; this expression
 * exists to make the SQL prefix filter a correct superset rather than a filter
 * that quietly excludes everything.
 */
export function comparablePathColumnSql(column: string, caseInsensitive = process.platform === "win32"): string {
    const separatorNormalized = `REPLACE(${column}, '\\', '/')`;
    return caseInsensitive
        ? `LOWER(${separatorNormalized})`
        : separatorNormalized;
}

/**
 * Index range on `comparablePathColumnSql` that holds every path below a
 * directory. It can hold more, so confirm membership in JS. Null means the
 * directory gives no usable prefix.
 */
export function directorySqlPrefixBounds(
    directory: string,
    caseInsensitive = process.platform === "win32",
): { lower: string; upper: string } | null {
    const slashNormalized = normalizeComparablePath(directory, false);
    if (!slashNormalized) return null;
    if (!caseInsensitive) {
        return { lower: `${slashNormalized}/`, upper: `${slashNormalized}0` };
    }
    // SQLite LOWER() folds ASCII A-Z only, while case-insensitive filesystems
    // fold Unicode too. Stop at the first segment with other characters.
    const segments = slashNormalized.split("/");
    const firstNonAsciiIndex = segments.findIndex((segment) => /\P{ASCII}/u.test(segment));
    const asciiSegments = firstNonAsciiIndex === -1 ? segments : segments.slice(0, firstNonAsciiIndex);
    if (asciiSegments.length === 0) return null;
    const asciiPrefix = asciiSegments.join("/").toLowerCase();
    return { lower: `${asciiPrefix}/`, upper: `${asciiPrefix}0` };
}

/**
 * True when two paths resolve to the exact same directory link (same path or a
 * case-insensitive alias of one entry), as opposed to two distinct hard links
 * to the same inode. Unlinking one alias of a single link destroys the file.
 */
export function isSameFilesystemLink(left: string, right: string): boolean {
    const resolvedLeft = path.resolve(left);
    const resolvedRight = path.resolve(right);
    if (resolvedLeft === resolvedRight) return true;
    if (!sameDirectoryEntry(resolvedLeft, resolvedRight)) return false;

    const leftParent = path.dirname(resolvedLeft);
    const rightParent = path.dirname(resolvedRight);
    if (!sameDirectoryEntry(leftParent, rightParent)) return false;

    const leftName = path.basename(resolvedLeft);
    const rightName = path.basename(resolvedRight);
    if (leftName === rightName) return true;

    try {
        const entries = fs.readdirSync(leftParent);
        // Two distinct directory entries exist only when both literal names are present.
        return !(entries.includes(leftName) && entries.includes(rightName));
    } catch {
        return true;
    }
}

const LINK_UNSUPPORTED_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]);

/**
 * Move a file on the same device without overwriting an existing destination.
 * Uses linkSync + unlinkSync when hardlinks work; falls back to lstatSync +
 * renameSync on filesystems that reject hardlinks (SMB/CIFS, exFAT, FUSE,
 * fs.protected_hardlinks=1). Rethrows EXDEV for cross-device copy callers.
 */
export function moveFileNoOverwrite(sourcePath: string, destinationPath: string): void {
    try {
        fs.linkSync(sourcePath, destinationPath);
        fs.unlinkSync(sourcePath);
        return;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !LINK_UNSUPPORTED_CODES.has(code)) {
            throw error;
        }
    }
    try {
        fs.lstatSync(destinationPath);
        const existsErr = new Error(`Destination already exists: ${destinationPath}`) as NodeJS.ErrnoException;
        existsErr.code = "EEXIST";
        throw existsErr;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }
    fs.renameSync(sourcePath, destinationPath);
}

/**
 * `{TIDAL-25701976}` / `{apple-music-xyz}` tokens Discogenius writes into
 * library filenames. The token is a (provider, provider_id) pair, so scan can
 * resolve it without guessing from a bare numeric id.
 */
export function parseProviderFilenameToken(stem: string): { provider: string; providerId: string } | null {
    const match = String(stem || "").match(/\{([A-Za-z][A-Za-z0-9-]*)-([^}]+)\}/);
    if (!match) return null;
    return { provider: match[1].toLowerCase(), providerId: match[2] };
}
