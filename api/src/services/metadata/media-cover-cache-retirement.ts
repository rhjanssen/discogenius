import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { db, withSqliteWriteGate } from "../../database.js";
import { acquireMediaFileLocks } from "../mediafiles/media-file-lock.js";
import { fsyncDirectory } from "../mediafiles/media-file-rewrite.js";
import {
  VIDEO_MEDIA_COVER_RELOCATE_END,
  VIDEO_MEDIA_COVER_RELOCATE_PREFIX,
} from "../catalog/catalog-recording-reconciliation.js";
import { artworkKey, storeArtworkSource, type ArtworkIdentity } from "./media-cover-state.js";
import { artworkLinkOwnsTrackedPath, readLegacyArtworkLinkCandidates, legacyArtworkManifestWitness } from "./media-cover-library-storage.js";
import { commitArtworkProxies, hasCurrentArtworkProxies } from "./media-cover-proxy-storage.js";
import { decodeArtworkImage } from "./media-cover-image.js";
import { materializeMediaCoverToFile } from "./media-cover-materialization.js";
import {
  getMediaCoverFolder,
  getSelectedArtworkSource,
  normalizeArtworkUrl,
  normalizeMediaCoverEntityId,
  prepareResizedMediaCovers,
} from "./media-cover-service.js";

type Witness = { stat: string; hash: string; size: number };
type Intent = { file_identity: string; source_snapshot: string; byte_size: number; phase: string };

/** Replay older failed attempts before a new sweep. The journal retains the old
 * command's identity/counters; a new command cannot erase or adopt its evidence. */
export async function recoverPreparedArtworkRetirements(root: string, checkpoint:()=>Promise<void>, limit=25):Promise<boolean> {
  const pending=db.prepare(`SELECT command_id,source_path FROM ArtworkCacheRetirement
    WHERE phase='prepared' ORDER BY command_id,source_path LIMIT ?`).all(limit) as Array<{command_id:number;source_path:string}>;
  for (const item of pending) {
    const relative=path.relative(root,item.source_path);
    const parts=relative.split(path.sep);
    const families:Record<string,ArtworkIdentity["coverEntity"]>={Albums:"Album",AlbumEditions:"Edition",Videos:"Video"};
    const family=parts.length===3 ? families[parts[0]] : parts.length===2 ? "Artist" : undefined;
    if (!family || path.isAbsolute(relative) || parts.some(part=>!part || part===".." || part===".")) throw new Error("Prepared artwork retirement escaped the current cache root");
    const filename=parts.at(-1)!;
    const identity:ArtworkIdentity={coverEntity:family,entityId:parts.at(-2)!,coverType:path.parse(filename).name};
    if (path.join(getMediaCoverFolder(identity.entityId,family),filename)!==item.source_path) throw new Error("Prepared artwork retirement does not match its canonical cache path");
    await checkpoint();
    await retireLegacyArtworkOrigin(item.command_id,identity,filename);
  }
  return Boolean(db.prepare("SELECT 1 FROM ArtworkCacheRetirement WHERE phase='prepared' LIMIT 1").get());
}

/** Constant-time counters commit with each file outcome, not repeated SUM scans
 * over an ever-growing retirement history. Caller owns writer admission. */
function outcome(commandId: number, origin: string, phase: "retired" | "protected", original: Witness|null, reason: string|null): void {
  db.transaction(()=>{
    const old=db.prepare("SELECT phase,byte_size FROM ArtworkCacheRetirement WHERE command_id=? AND source_path=?")
      .get(commandId,origin) as {phase:string;byte_size:number}|undefined;
    if (!old) db.prepare(`INSERT INTO ArtworkCacheRetirement(command_id,source_path,file_identity,source_snapshot,byte_size,phase,reason)
      VALUES (?,?,?,'',?,?,?)`).run(commandId,origin,JSON.stringify(original),original?.size??0,phase,reason);
    else db.prepare("UPDATE ArtworkCacheRetirement SET phase=?,reason=? WHERE command_id=? AND source_path=?").run(phase,reason,commandId,origin);
    const size=old?.byte_size??original?.size??0;
    db.prepare("INSERT INTO ArtworkCacheRuns(command_id) VALUES (?) ON CONFLICT DO NOTHING").run(commandId);
    db.prepare("UPDATE ArtworkCacheRuns SET retired=retired+?,protected=protected+?,bytes=bytes+? WHERE command_id=?")
      .run(Number(phase==="retired")-Number(old?.phase==="retired"),Number(phase==="protected")-Number(old?.phase==="protected"),
        (Number(phase==="retired")-Number(old?.phase==="retired"))*size,commandId);
  })();
}

function stat(file: string): string | null {
  try {
    const s = fs.lstatSync(file,{bigint:true});
    if (!s.isFile() || s.isSymbolicLink()) throw new Error("Artwork path is not a regular file");
    return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(":");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

export function artworkDirectoryIdentity(directory: string): string {
  const s = fs.lstatSync(directory,{bigint:true});
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("Artwork directory is unavailable or linked");
  return [s.dev,s.ino].join(":");
}

function ancestors(file: string, root: string): string {
  const relative = path.relative(root,file);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Artwork path escaped its root");
  const evidence: string[] = [];
  let directory = path.dirname(file);
  while (true) {
    evidence.push(`${directory}:${artworkDirectoryIdentity(directory)}`);
    if (directory === root) return JSON.stringify(evidence);
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error("Artwork ancestors escaped the root");
    directory = parent;
  }
}

async function witness(file: string): Promise<Witness | null> {
  const before = stat(file);
  if (!before) return null;
  const size = Number((await fsp.lstat(file)).size);
  if (size > 32 * 1024 * 1024) throw new Error("Artwork exceeds the 32 MiB admission limit");
  const bytes = await fsp.readFile(file);
  if (stat(file) !== before) throw new Error("Artwork changed while hashing");
  return {stat:before,hash:createHash("sha256").update(bytes).digest("hex"),size};
}

/** Indexed owner probes. A catalogue-only item may reacquire its selected
 * artwork at import; an imported item needs an exact tracked library master. */
function ownership(identity: ArtworkIdentity): { exists: boolean; owned: boolean } {
  const id = String(identity.entityId);
  const scope = {
    Artist: {table:"ArtistMetadata",media:"artist_metadata_id",sidecar:"canonical_artist_mbid"},
    Album: {table:"Albums",media:"release_group_id",sidecar:"canonical_release_group_mbid"},
    Edition: {table:"AlbumEditions",media:"album_edition_id",sidecar:"canonical_release_mbid"},
    Video: {table:"Recordings",media:"recording_id",sidecar:"canonical_recording_mbid"},
  }[identity.coverEntity];
  const row = db.prepare(`SELECT id,mbid FROM ${scope.table} WHERE ${identity.coverEntity === "Video" ? "id=? AND is_video=1" : "mbid=?"}`)
    .get(id) as {id:number;mbid:string|null} | undefined;
  if (!row) return {exists:false,owned:false};
  return {exists:true,owned:Boolean(db.prepare(`SELECT 1 FROM TrackFiles WHERE ${scope.media}=? LIMIT 1`).get(row.id)
    || db.prepare(`SELECT 1 FROM MetadataFiles WHERE ${scope.sidecar}=? LIMIT 1`).get(row.mbid))};
}

function links(identity: ArtworkIdentity) {
  return db.prepare(`SELECT file.file_path,link.content_hash,link.metadata_file_id,file.library_root
    FROM ArtworkLibraryLinks link JOIN MetadataFiles file ON file.id=link.metadata_file_id
    WHERE link.cover_entity=? AND link.entity_id=? AND link.cover_type=?
    ORDER BY link.metadata_file_id LIMIT 51`).all(...artworkKey(identity)) as Array<{
      file_path:string;content_hash:string;metadata_file_id:number;library_root:string;
    }>;
}

/** Register all legacy source/link evidence in a separate first pass. No
 * library image is replaced here: competing edition/role selections must be
 * visible before the later pass considers replacing or retiring any original. */
export async function adoptLegacyArtworkState(identity:ArtworkIdentity):Promise<boolean> {
  if (!/^[a-z0-9_-]+$/i.test(identity.coverType)) throw new Error("Invalid legacy artwork role");
  const folder=getMediaCoverFolder(identity.entityId,identity.coverEntity);
  const root=path.dirname(getMediaCoverFolder("__root_probe__","Artist"));
  const legacy=readLegacyArtworkLinkCandidates(identity,folder);
  const sourceFile=path.join(folder,`.${identity.coverType}.source.json`);
  const release=await acquireMediaFileLocks([legacy.file,sourceFile,...legacy.links.map(row=>row.file_path)]);
  try {
    const directoryEvidence=ancestors(sourceFile,root);
    const sourceWitness=legacyArtworkManifestWitness(sourceFile);
    const source=getSelectedArtworkSource(identity.entityId,identity.coverEntity,identity.coverType);
    const owners=ownership(identity);
    if (!owners.exists) return false; // Never invent a catalogue identity from a marker.
    const sourceExists=()=>Boolean(db.prepare("SELECT 1 FROM ArtworkSources WHERE cover_entity=? AND entity_id=? AND cover_type=?").get(...artworkKey(identity)));
    if (!legacy.links.length && (!source || sourceExists())) return false;
    const admitted:Array<{row:typeof legacy.links[number];file:Witness;directory:string}>=[];
    for (const row of legacy.links) {
      const directory=ancestors(row.file_path,path.resolve(row.library_root));
      const file=await witness(row.file_path);
      if (!file || file.hash!==row.content_hash) throw new Error("Legacy artwork sidecar differs from its publication hash");
      admitted.push({row,file,directory});
    }
    await withSqliteWriteGate(()=>{
      if (ancestors(sourceFile,root)!==directoryEvidence || legacyArtworkManifestWitness(sourceFile)!==sourceWitness
        || legacyArtworkManifestWitness(legacy.file)!==legacy.witness
        || JSON.stringify(getSelectedArtworkSource(identity.entityId,identity.coverEntity,identity.coverType))!==JSON.stringify(source)
        || JSON.stringify(ownership(identity))!==JSON.stringify(owners)) throw new Error("Legacy artwork evidence changed during admission");
      db.transaction(()=>{
        for (const {row,file,directory} of admitted) {
          if (stat(row.file_path)!==file.stat || ancestors(row.file_path,path.resolve(row.library_root))!==directory
            || !artworkLinkOwnsTrackedPath(identity,row.file_path,row.metadata_file_id)) throw new Error("Legacy artwork file ownership changed");
          const current=db.prepare(`SELECT content_hash,metadata_file_id FROM ArtworkLibraryLinks
            WHERE cover_entity=? AND entity_id=? AND cover_type=? AND file_path=?`).get(...artworkKey(identity),row.file_path) as {content_hash:string;metadata_file_id:number|null}|undefined;
          if (current && (current.content_hash!==row.content_hash || (current.metadata_file_id!==null && current.metadata_file_id!==row.metadata_file_id)))
            throw new Error("Legacy artwork cannot override current durable provenance");
          db.prepare(`INSERT INTO ArtworkLibraryLinks(cover_entity,entity_id,cover_type,file_path,content_hash,metadata_file_id)
            VALUES (?,?,?,?,?,?) ON CONFLICT(cover_entity,entity_id,cover_type,file_path)
            DO UPDATE SET metadata_file_id=excluded.metadata_file_id`).run(...artworkKey(identity),row.file_path,row.content_hash,row.metadata_file_id);
        }
        // Preserve manual/non-fetchable selections too. They cannot authorize
        // origin retirement, but must prevent another asset replacing their art.
        if (source && !sourceExists()) storeArtworkSource(identity,source);
      })();
    },"admit legacy artwork provenance");
    return legacy.hasMore;
  } finally {release();}
}

/** Discover role names from explicit original/source/library files, including
 * assets whose old cache origin has already been removed. */
export async function nextLegacyArtworkRoles(directory:string,after:string,limit=10):Promise<string[]> {
  const roles=new Set<string>();
  const stream=await fsp.opendir(directory);
  for await(const entry of stream) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const match=entry.name.match(/^\.([a-z0-9_-]+)\.(?:source|library)\.json$/i)
      ?? entry.name.match(/^([a-z0-9_-]+)\.(?:jpg|jpeg|png|webp|gif)$/i);
    const role=match?.[1];
    if (!role || /-\d+$/i.test(role) || role<=after) continue;
    roles.add(role);
    if (roles.size>limit) roles.delete([...roles].sort().at(-1)!);
  }
  return [...roles].sort();
}

/** One regular cache origin only. Heavy reads/decoding/hashing occur outside
 * writer admission. The prepared intent survives a process exit after unlink. */
export async function retireLegacyArtworkOrigin(commandId: number, identity: ArtworkIdentity, filename: string): Promise<void> {
  if (!/^[a-z0-9_-]+\.(jpg|jpeg|png|webp|gif)$/i.test(filename)
    || /-\d+\.[^.]+$/i.test(filename) || path.parse(filename).name !== identity.coverType) throw new Error("Not an artwork origin filename");
  const folder = getMediaCoverFolder(identity.entityId,identity.coverEntity);
  const root = path.dirname(getMediaCoverFolder("__root_probe__","Artist"));
  const origin = path.join(folder,filename);
  const heights = identity.coverEntity === "Video" ? [250] : [250,500];
  const proxyPaths = heights.map(height=>path.join(folder,`${identity.coverType}-${height}.jpg`));
  let candidates = links(identity);
  if (candidates.length > 50) throw new Error("Artwork has too many linked destinations for one retirement unit");
  const release = await acquireMediaFileLocks([origin,...proxyPaths,...candidates.map(row=>row.file_path)]);
  let original: Witness | null = null;
  try {
    const previous = db.prepare("SELECT file_identity,source_snapshot,byte_size,phase FROM ArtworkCacheRetirement WHERE command_id=? AND source_path=?")
      .get(commandId,origin) as Intent | undefined;
    if (previous?.phase === "protected") return;
    original = await witness(origin);
    // The unlink already happened. Settling its durable accounting must not
    // rewrite a newer selected source or require yesterday's owner to persist.
    // This branch performs no filesystem mutation; a replaced origin is handled
    // below by the original physical witness and current ownership checks.
    if (!original && previous?.phase === "prepared") {
      await withSqliteWriteGate(()=>{
        if (stat(origin)!==null) throw new Error("Prepared origin was replaced during recovery");
        outcome(commandId,origin,"retired",null,null);
      },"settle completed artwork cache unlink");
      return;
    }
    if (!original && previous?.phase !== "prepared") return;
    const directories = ancestors(origin,root);
    if (previous?.phase === "retired" && original) throw new Error("Previously retired origin was externally replaced");
    if (previous?.phase === "prepared" && original && JSON.stringify(original)!==previous.file_identity) throw new Error("Prepared origin was externally replaced");
    let source = getSelectedArtworkSource(identity.entityId,identity.coverEntity,identity.coverType);
    if (!source || !normalizeArtworkUrl(source.url) || !source.contentHash
      || !["canonical","provider"].includes(source.fulfilledBy ?? "")) throw new Error("No recoverable selected artwork source");
    const owners = ownership(identity);
    if (!owners.exists) throw new Error("No authoritative catalogue owner");
    // Upgrade an explicitly linked legacy sidecar from the selected origin.
    // Do not infer destinations from folder names or create alternate masters.
    // The old link hash proves it has not been manually edited since publication.
    // A prepared retirement already had admitted masters/proxies. Replaying
    // it must not publish new art before its old snapshot has been validated.
    if (previous?.phase!=="prepared" && owners.owned && original?.hash===source.contentHash) {
      for (const row of candidates) {
        if (row.content_hash===source.contentHash) continue;
        if (!artworkLinkOwnsTrackedPath(identity,row.file_path,row.metadata_file_id)) continue;
        ancestors(row.file_path,path.resolve(row.library_root));
        const current=await witness(row.file_path);
        if (!current || current.hash!==row.content_hash) throw new Error("Legacy sidecar was changed outside managed artwork publication");
        const competing=db.prepare(`SELECT link.cover_entity,link.entity_id,link.cover_type FROM ArtworkLibraryLinks link
          JOIN ArtworkSources selected ON selected.cover_entity=link.cover_entity AND selected.entity_id=link.entity_id
            AND selected.cover_type=link.cover_type AND selected.content_hash=link.content_hash
          WHERE link.metadata_file_id=? AND link.content_hash=?`).all(row.metadata_file_id,current.hash) as Array<{
            cover_entity:ArtworkIdentity["coverEntity"];entity_id:string;cover_type:string;
          }>;
        if (competing.some(item=>item.cover_entity!==identity.coverEntity || item.entity_id!==String(identity.entityId) || item.cover_type!==identity.coverType)) {
          throw new Error("Library sidecar belongs to another selected artwork asset");
        }
        const result=await materializeMediaCoverToFile({entityId:identity.entityId,coverEntity:identity.coverEntity,
          coverTypes:identity.coverType,outputPath:row.file_path,libraryRoot:row.library_root});
        if (result==="missing") throw new Error("Selected full-resolution origin could not be adopted");
      }
      candidates=links(identity);
      source=getSelectedArtworkSource(identity.entityId,identity.coverEntity,identity.coverType)!;
    }
    if (!hasCurrentArtworkProxies(identity,folder,source,heights)) {
      if (previous?.phase==="prepared") throw new Error("Prepared retirement proxy provenance changed");
      // Conversion can change the selected content hash. Rebuild proxies from
      // the newly published exact library master, never from a display proxy.
      let proxyMaster = original?.hash === source.contentHash ? {path:origin,file:original} : null;
      if (!proxyMaster && owners.owned) {
        for (const row of candidates) {
          if (row.content_hash !== source.contentHash || !artworkLinkOwnsTrackedPath(identity,row.file_path,row.metadata_file_id)) continue;
          ancestors(row.file_path,path.resolve(row.library_root));
          const file = await witness(row.file_path);
          if (file?.hash === source.contentHash) {proxyMaster={path:row.file_path,file};break;}
        }
      }
      if (!proxyMaster) throw new Error("Selected proxies need repair from a verified source");
      const bytes = await fsp.readFile(proxyMaster.path);
      if (stat(proxyMaster.path) !== proxyMaster.file.stat || createHash("sha256").update(bytes).digest("hex") !== source.contentHash) throw new Error("Master changed before proxy derivation");
      const decoded = await decodeArtworkImage(bytes,path.extname(proxyMaster.path).toLowerCase().replace(/^\.jpeg$/,".jpg"));
      const derivatives = prepareResizedMediaCovers(bytes,path.extname(proxyMaster.path),heights,decoded);
      if (derivatives.length !== heights.length || !await commitArtworkProxies({identity,folder,source,expectedSource:source,
        derivatives,preferenceIsCurrent:()=>true})) throw new Error("Selected source changed during proxy publication");
      source = getSelectedArtworkSource(identity.entityId,identity.coverEntity,identity.coverType)!;
    }
    const proxies = await Promise.all(proxyPaths.map(witness));
    if (proxies.some(item=>!item) || !hasCurrentArtworkProxies(identity,folder,source,heights)) throw new Error("Proxy bytes do not match durable provenance");
    const proxyRows = () => db.prepare(`SELECT height,source_hash,content_hash,byte_size FROM ArtworkProxyVariants
      WHERE cover_entity=? AND entity_id=? AND cover_type=? ORDER BY height`).all(...artworkKey(identity));
    const proxySnapshot = JSON.stringify(proxyRows());
    let master: {row:typeof candidates[number];file:Witness;ancestors:string} | null = null;
    if (owners.owned) {
      for (const row of candidates) {
        if (row.content_hash !== source.contentHash || !artworkLinkOwnsTrackedPath(identity,row.file_path,row.metadata_file_id)) continue;
        try {
          const directoryEvidence = ancestors(row.file_path,path.resolve(row.library_root));
          const file = await witness(row.file_path);
          if (file?.hash === source.contentHash) {master={row,file,ancestors:directoryEvidence};break;}
        } catch { /* Never use an offline, linked or externally edited master. */ }
      }
      if (!master) throw new Error("Imported artwork has no exact tracked full-resolution master");
    }
    const snapshot = JSON.stringify({source,owners,master:master?.row ?? null,proxies:proxySnapshot});
    if (previous?.phase === "prepared" && previous.source_snapshot !== snapshot) throw new Error("Prepared retirement ownership or source changed");
    const checkFiles = () => {
      if (ancestors(origin,root)!==directories || (original ? stat(origin)!==original.stat : stat(origin)!==null)
        || proxies.some((file,index)=>stat(proxyPaths[index])!==file!.stat)) throw new Error("Artwork retirement witnesses changed");
      if (master && (stat(master.row.file_path)!==master.file.stat
        || ancestors(master.row.file_path,path.resolve(master.row.library_root))!==master.ancestors)) throw new Error("Library master ownership changed");
    };
    const checkDb = () => {
      if (JSON.stringify(getSelectedArtworkSource(identity.entityId,identity.coverEntity,identity.coverType))!==JSON.stringify(source)
        || JSON.stringify(ownership(identity))!==JSON.stringify(owners)
        || JSON.stringify(proxyRows())!==proxySnapshot) throw new Error("Artwork retirement witnesses changed");
      if (master && (!artworkLinkOwnsTrackedPath(identity,master.row.file_path,master.row.metadata_file_id)
        || JSON.stringify(links(identity).find(row=>row.metadata_file_id===master!.row.metadata_file_id))!==JSON.stringify(master.row))) throw new Error("Library master ownership changed");
    };
    if (!previous) {
      checkFiles();
      await withSqliteWriteGate(()=>{
        checkDb();
        db.prepare(`INSERT INTO ArtworkCacheRetirement(command_id,source_path,file_identity,source_snapshot,byte_size,phase)
          VALUES (?,?,?,?,?,'prepared')`).run(commandId,origin,JSON.stringify(original),snapshot,original!.size);
      },"artwork cache retirement intent");
    }
    checkFiles();
    if (original) await fsp.unlink(origin);
    await withSqliteWriteGate(()=>{
      checkDb();
      outcome(commandId,origin,"retired",original,null);
    },"retire witnessed artwork origin");
  } catch (error) {
    // A missing origin after a prepared unlink may mean the outcome transaction
    // failed. Keep the intent retryable rather than converting it to a terminal
    // protected row and losing recovery accounting.
    const pending = db.prepare("SELECT phase FROM ArtworkCacheRetirement WHERE command_id=? AND source_path=?")
      .get(commandId,origin) as {phase:string}|undefined;
    if (pending?.phase === "prepared" && stat(origin) === null) throw error;
    await withSqliteWriteGate(()=>outcome(commandId,origin,"protected",original,error instanceof Error ? error.message : String(error)),"protect artwork origin");
  } finally {release();}
}

/** Keep only the next bounded page, never a whole cache inventory in memory. */
export async function nextArtworkOrigins(directory: string, after: string, limit = 10): Promise<string[]> {
  return nextEntries(directory,after,limit,entry=>entry.isFile() && !entry.isSymbolicLink()
    && /^[a-z0-9_-]+\.(jpg|jpeg|png|webp|gif)$/i.test(entry.name) && !/-\d+\.[^.]+$/i.test(entry.name));
}

async function nextEntries(directory: string, after: string, limit: number, accept: (entry: fs.Dirent)=>boolean): Promise<string[]> {
  const page: string[] = [];
  const stream = await fsp.opendir(directory);
  for await (const entry of stream) {
    if (!accept(entry) || entry.name <= after) continue;
    if (page.length === limit && entry.name >= page[page.length-1]) continue;
    page.push(entry.name);page.sort();
    if (page.length>limit) page.pop();
  }
  return page;
}

async function lstatOrNull(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isLiveRecordingEntityId(entityId: string): boolean {
  if (/^\d+$/.test(entityId)) {
    return Boolean(db.prepare("SELECT 1 FROM Recordings WHERE id = ? LIMIT 1").get(Number(entityId)));
  }
  return Boolean(db.prepare("SELECT 1 FROM Recordings WHERE mbid = ? LIMIT 1").get(entityId));
}

/**
 * Reconcile pending `Videos/{oldId}` -> `Videos/{newId}` cache folder moves
 * recorded transactionally during recording merges.
 *
 * Only renames when the source is no longer a live recording, holds no
 * ArtworkSources row, the target recording exists, and the destination folder
 * is absent. Never deletes covers and never throws on filesystem errors;
 * transient errors keep their pending intent for the next pass or restart.
 */
export async function reconcilePendingVideoMediaCoverFolders(options?: {
  isCancelled?: () => boolean;
  isTimedOut?: () => boolean;
  yieldToEventLoop?: () => Promise<void>;
}): Promise<number> {
  const pending = db.prepare(`
    SELECT key, value FROM config
    WHERE key >= ? AND key < ?
    ORDER BY key ASC
  `).all(VIDEO_MEDIA_COVER_RELOCATE_PREFIX, VIDEO_MEDIA_COVER_RELOCATE_END) as Array<{ key: string; value: string }>;
  if (pending.length === 0) return 0;

  const yieldFn = options?.yieldToEventLoop ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
  const clearPending = async (key: string, expectedValue: string) => {
    await withSqliteWriteGate(
      () => db.prepare("DELETE FROM config WHERE key = ? AND value = ?").run(key, expectedValue),
      "artwork:video-folder-relocate",
    );
  };

  let relocated = 0;
  for (const { key, value: toId } of pending) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.isTimedOut?.()) break;
    await yieldFn();

    const fromId = key.slice(VIDEO_MEDIA_COVER_RELOCATE_PREFIX.length);
    if (
      !fromId
      || !toId
      || fromId === toId
      || normalizeMediaCoverEntityId(fromId) !== fromId
      || normalizeMediaCoverEntityId(toId) !== toId
      || !/^\d+$/.test(toId)
    ) {
      await clearPending(key, toId);
      continue;
    }

    let sourceFolder: string;
    let targetFolder: string;
    try {
      sourceFolder = getMediaCoverFolder(fromId, "Video");
      targetFolder = getMediaCoverFolder(toId, "Video");
    } catch (error) {
      console.warn(`[MediaCover] Ignoring invalid video relocation ${fromId} -> ${toId}:`, error instanceof Error ? error.message : error);
      await clearPending(key, toId);
      continue;
    }

    let release: (() => void) | null = null;
    try {
      release = await acquireMediaFileLocks([sourceFolder, targetFolder]);
      if (isLiveRecordingEntityId(fromId)) {
        console.warn(`[MediaCover] Refusing to relocate live video folder Videos/${fromId} -> Videos/${toId}`);
        await clearPending(key, toId);
        continue;
      }
      if (db.prepare("SELECT 1 FROM ArtworkSources WHERE cover_entity = 'Video' AND entity_id = ? LIMIT 1").get(fromId)) {
        console.warn(`[MediaCover] Refusing to relocate Videos/${fromId}; DB still holds ArtworkSources for it`);
        await clearPending(key, toId);
        continue;
      }
      if (!isLiveRecordingEntityId(toId)) {
        console.warn(`[MediaCover] Skipping relocation Videos/${fromId} -> Videos/${toId}; target recording no longer exists`);
        await clearPending(key, toId);
        continue;
      }

      const sourceStat = await lstatOrNull(sourceFolder);
      if (!sourceStat) {
        await clearPending(key, toId);
        continue;
      }
      if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
        console.warn(`[MediaCover] Refusing to relocate non-directory video cache entry Videos/${fromId}`);
        await clearPending(key, toId);
        continue;
      }
      const targetStat = await lstatOrNull(targetFolder);
      if (targetStat) {
        console.warn(`[MediaCover] Leaving Videos/${fromId} untouched; destination Videos/${toId} already exists`);
        await clearPending(key, toId);
        continue;
      }

      // Guard against a concurrent merge chain rewriting this pending entry (A -> B to A -> C).
      const currentTarget = db.prepare("SELECT value FROM config WHERE key = ?").pluck().get(key);
      if (currentTarget !== toId) continue;

      await fsp.mkdir(path.dirname(targetFolder), { recursive: true });
      await fsp.rename(sourceFolder, targetFolder);
      fsyncDirectory(path.dirname(targetFolder));
      await clearPending(key, toId);
      relocated += 1;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        const stillExists = await lstatOrNull(sourceFolder).catch(() => null);
        if (!stillExists) await clearPending(key, toId);
      } else if (code === "EEXIST" || code === "ENOTEMPTY") {
        console.warn(`[MediaCover] Leaving Videos/${fromId} untouched; destination Videos/${toId} already exists`);
        await clearPending(key, toId);
      } else {
        console.warn(`[MediaCover] Could not relocate Videos/${fromId} -> Videos/${toId}; retrying later:`, error instanceof Error ? error.message : error);
      }
    } finally {
      release?.();
    }
  }
  return relocated;
}
