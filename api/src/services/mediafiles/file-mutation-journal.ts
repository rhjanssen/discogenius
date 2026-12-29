import fs from "node:fs";
import path from "node:path";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";
import { createHash, randomUUID } from "node:crypto";
import { db, withSqliteWriteGate } from "../../database.js";
import {
    claimFileMutationOwner,
    currentDiskAdmissionCommandId,
    isFileMutationOwnedByLiveThread,
    releaseFileMutationOwner,
    withAlbumFolders,
    withHddIoPermit,
    type DiskAdmissionMeta,
} from "../commands/disk-admission.js";
import { withMediaFileLocks } from "./media-file-lock.js";
import { tableIdColumn, type RenameTableName } from "./rename-track-file-paths.js";
import { LibraryCleanupJournal } from "./library-cleanup-journal.js";
import { ArtworkMutationJournal } from "../metadata/artwork-mutation-journal.js";
import { hasPendingInPlaceTagUndo, recoverInPlaceTagUndos } from "./in-place-tag-undo.js";
import { recycleLibraryFile } from "./recycle-bin.js";
import { isSameFilesystemLink, moveFileNoOverwrite, pathsDifferOnlyByCase, renameToCanonicalCase } from "./path-utils.js";

type Intent = {
    id: string; table_name: RenameTableName; row_id: number;
    operation: "move" | "delete"; phase: "prepared" | "committed";
    source_path: string; destination_path: string; temporary_path: string;
    source_stat: string; source_sha256: string | null; row_snapshot: string;
};
const identityFields = ["file_path", "relative_path", "library_root", "library_slot", "artist_id", "artist_metadata_id",
    "recording_id", "track_id", "album_edition_id", "release_group_id", "canonical_artist_mbid",
    "canonical_recording_mbid", "canonical_track_mbid", "canonical_release_mbid", "canonical_release_group_mbid"];
const snapshot = (row: Record<string, unknown>) => JSON.stringify(Object.fromEntries(identityFields.map(k => [k, row[k] ?? null])));
function statIdentity(file: string): string {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error(`File mutation requires a regular file: ${file}`);
    return JSON.stringify({ dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtime: String(stat.mtimeNs) });
}
async function sha256(file: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
}

const isLibraryCleanupRunning = () => Boolean(
    db.prepare("SELECT 1 FROM commands WHERE status = 'started' AND name = 'CleanupLibrary' LIMIT 1").get());

/** Filesystem and SQLite cannot share a transaction. Persist intent first,
 * commit its acknowledgement with the exact file row, and recover uncommitted
 * moves by restoring the previous path. */
export class FileMutationJournal {
    private static get(id: string): Intent {
        const intent = db.prepare("SELECT * FROM FileMutationJournal WHERE id = ?").get(id) as Intent | undefined;
        if (!intent) throw new Error("File mutation intent is missing");
        return intent;
    }
    private static row(intent: Intent): Record<string, unknown> | undefined {
        return db.prepare(`SELECT * FROM ${intent.table_name} WHERE ${tableIdColumn(intent.table_name)} = ?`)
            .get(intent.row_id) as Record<string, unknown> | undefined;
    }
    /** An intent whose recovery failed (an unreadable disk, say) is retried and
     * reported in health, but one file never holds up the rest of the library. */
    static hasPending(options: { ignoreLiveOwners?: boolean } = {}): boolean {
        const ignoreLiveOwners = options.ignoreLiveOwners === true;
        const hasFmjPending = ignoreLiveOwners
            ? (db.prepare("SELECT id FROM FileMutationJournal WHERE recovery_error IS NULL").all() as Array<{ id: string }>)
                .some(({ id }) => !isFileMutationOwnedByLiveThread(id))
            : Boolean(db.prepare("SELECT 1 FROM FileMutationJournal WHERE recovery_error IS NULL LIMIT 1").get());
        return hasFmjPending
            || LibraryCleanupJournal.hasPending()
            || ArtworkMutationJournal.hasBlocking({ ignoreLiveOwners })
            || hasPendingInPlaceTagUndo();
    }
    static async prepare(table: RenameTableName, rowId: number, storedPath: string, source: string,
        destination: string | null): Promise<string> {
        const id = randomUUID();
        const operation = destination === null ? "delete" : "move";
        const target = destination ?? path.join(path.dirname(source), `.discogenius-delete-${id}${path.extname(source)}`);
        const temporary = path.join(path.dirname(target), `.discogenius-move-${id}.partial`);
        const sourceStat = statIdentity(source);
        if (fs.existsSync(target)) throw new Error(`Mutation destination already exists: ${target}`);
        claimFileMutationOwner(id);
        try {
            await withSqliteWriteGate(() => {
                const row = db.prepare(`SELECT * FROM ${table} WHERE ${tableIdColumn(table)} = ?`).get(rowId) as Record<string, unknown> | undefined;
                if (!row || row.file_path !== storedPath) throw new Error("File row changed before move intent");
                db.prepare(`INSERT INTO FileMutationJournal
                    (id, table_name, row_id, operation, source_path, destination_path, temporary_path, source_stat, row_snapshot)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, table, rowId, operation, source, target, temporary, sourceStat, snapshot(row));
            }, "file-mutation:intent");
        } catch (error) {
            releaseFileMutationOwner(id);
            throw error;
        }
        return id;
    }
    static releaseLiveOwner(id: string): void {
        releaseFileMutationOwner(id);
    }
    static async move(id: string): Promise<string> {
        const intent = this.get(id);
        if (statIdentity(intent.source_path) !== intent.source_stat || fs.existsSync(intent.destination_path)) {
            throw new Error("File changed after its move intent");
        }
        const meta: DiskAdmissionMeta = {
            role: "rename",
            commandId: currentDiskAdmissionCommandId(),
            reason: "rename file",
        };
        // Source and destination folders, sorted by withAlbumFolders. The HDD
        // permit covers the bytes and is dropped before the hash is recorded;
        // media file locks stay inside the permit so lock order never inverts.
        const folders = [path.dirname(intent.source_path), path.dirname(intent.destination_path)];
        return withAlbumFolders(folders, meta, async () => {
            let needsCopy = false;
            await withHddIoPermit(meta, () => withMediaFileLocks([intent.source_path, intent.destination_path], async () => {
                fs.mkdirSync(path.dirname(intent.destination_path), { recursive: true });
                try {
                    moveFileNoOverwrite(intent.source_path, intent.destination_path);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
                    needsCopy = true;
                }
            }));
            if (!needsCopy) {
                libraryFoldersChanged(...folders);
                return intent.destination_path;
            }
            // Cross-device copying needs byte identity, whereas an ordinary
            // rename retains the original inode and requires no full-file read.
            const digest = await withHddIoPermit(meta, () => withMediaFileLocks([intent.source_path], () => sha256(intent.source_path)));
            if (statIdentity(intent.source_path) !== intent.source_stat) throw new Error("Source changed during move hashing");
            await withSqliteWriteGate(() => db.prepare("UPDATE FileMutationJournal SET source_sha256 = ? WHERE id = ? AND phase = 'prepared'")
                .run(digest, id), "file-mutation:copy-intent");
            await withHddIoPermit(meta, () => withMediaFileLocks([intent.source_path, intent.destination_path], async () => {
                fs.copyFileSync(intent.source_path, intent.temporary_path, fs.constants.COPYFILE_EXCL);
                if (await sha256(intent.temporary_path) !== digest) throw new Error("Cross-device copy verification failed");
                if (statIdentity(intent.source_path) !== intent.source_stat) throw new Error("Source changed during move copying");
                // Publish without replacing an external destination that appeared
                // during the copy. The temporary file is on the destination device.
                moveFileNoOverwrite(intent.temporary_path, intent.destination_path);
                if (statIdentity(intent.source_path) !== intent.source_stat) throw new Error("Source changed before move removal");
                fs.unlinkSync(intent.source_path);
            }));
            libraryFoldersChanged(...folders);
            return intent.destination_path;
        });
    }
    /** Called inside the same transaction as the file-row update/deletion. */
    static assertBeforeCommit(id: string): void {
        const intent = this.get(id);
        const row = this.row(intent);
        if (intent.phase !== "prepared" || !row || snapshot(row) !== intent.row_snapshot) {
            throw new Error("File identity changed before rename commit");
        }
    }
    static markCommitted(id: string): void {
        if (db.prepare("UPDATE FileMutationJournal SET phase = 'committed' WHERE id = ? AND phase = 'prepared'").run(id).changes !== 1) {
            throw new Error("File mutation commit lost its intent");
        }
    }
    private static async recoverIntent(id: string): Promise<void> {
        const intent = this.get(id);
        const meta: DiskAdmissionMeta = {
            role: "rename",
            commandId: currentDiskAdmissionCommandId(),
            reason: "recover file mutation",
        };
        const folders = [intent.source_path, intent.destination_path, intent.temporary_path].map((file) => path.dirname(file));
        await withAlbumFolders(folders, meta, async () => {
            await withHddIoPermit(meta, () => withMediaFileLocks(
                [intent.source_path, intent.destination_path],
                () => this.restoreIntentFiles(intent),
            ));
            await withSqliteWriteGate(() => db.prepare("DELETE FROM FileMutationJournal WHERE id = ?").run(id), "file-mutation:settled");
        });
    }
    /** The database decides which path is right; the bytes are never judged and
     * never overwritten. A file whose row changed or vanished meanwhile is left
     * for the library scan to identify. */
    private static async restoreIntentFiles(intent: Intent): Promise<void> {
        const { source_path: source, destination_path: destination } = intent;
        const committed = intent.phase === "committed"
            || Boolean(db.prepare(`SELECT 1 FROM ${intent.table_name} WHERE file_path = ?`).get(destination));
        const destinationExists = fs.existsSync(destination);
        if (committed) {
            if (intent.operation === "delete" && destinationExists && !recycleLibraryFile(destination, source)) {
                fs.unlinkSync(destination);
            }
        } else if (destinationExists && !fs.existsSync(source)) {
            await this.moveBack(intent);
        } else if (destinationExists && isSameFilesystemLink(source, destination)) {
            if (pathsDifferOnlyByCase(source, destination)) renameToCanonicalCase(destination, source);
            else fs.unlinkSync(destination);
        } else if (destinationExists && statIdentity(source) === statIdentity(destination)) {
            fs.unlinkSync(destination);
        } else if (destinationExists && intent.source_sha256 && await sha256(destination) === intent.source_sha256
            && await sha256(source) === intent.source_sha256) {
            fs.unlinkSync(destination);
        }
        fs.rmSync(intent.temporary_path, { force: true });
        fs.rmSync(this.rollbackPath(intent), { force: true });
    }
    private static rollbackPath(intent: Intent): string {
        return path.join(path.dirname(intent.source_path), `.discogenius-rollback-${intent.id}.partial`);
    }
    private static async moveBack(intent: Intent): Promise<void> {
        const { source_path: source, destination_path: destination } = intent;
        fs.mkdirSync(path.dirname(source), { recursive: true });
        try {
            moveFileNoOverwrite(destination, source);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
            const copy = this.rollbackPath(intent);
            fs.rmSync(copy, { force: true });
            fs.copyFileSync(destination, copy, fs.constants.COPYFILE_EXCL);
            if (await sha256(copy) !== await sha256(destination)) throw new Error("Rollback copy verification failed");
            moveFileNoOverwrite(copy, source);
            fs.unlinkSync(destination);
        }
    }
    static async recoverOne(id: string): Promise<void> {
        try { await this.recoverIntent(id); }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            try {
                await withSqliteWriteGate(() => db.prepare("UPDATE FileMutationJournal SET recovery_error = ? WHERE id = ?")
                    .run(message, id), "file-mutation:recovery-error");
            } catch {
                // Preserve the recovery failure if recording it also fails.
            }
            throw error;
        }
    }
    /** `abandonedOnly` leaves intents a live owner still holds. */
    static async recoverPending(options: { abandonedOnly?: boolean } = {}): Promise<string[]> {
        const abandonedOnly = options.abandonedOnly === true;
        const ids = db.prepare("SELECT id FROM FileMutationJournal ORDER BY created_at, id").all() as Array<{ id: string }>;
        // In-place tag undos live in a config spool, not this table: recording
        // them would take the write gate while the retag still holds the HDD
        // permit. This is still the only startup recovery entry.
        const errors: string[] = await recoverInPlaceTagUndos({ abandonedOnly });
        errors.push(...await ArtworkMutationJournal.recoverPending({ abandonedOnly }));
        if (!abandonedOnly || !isLibraryCleanupRunning()) errors.push(...await LibraryCleanupJournal.recoverPending());
        for (const { id } of ids) {
            if (isFileMutationOwnedByLiveThread(id, { otherThreadOnly: !abandonedOnly })) continue;
            try { await this.recoverOne(id); }
            catch (error) { errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`); }
        }
        return errors;
    }
}
