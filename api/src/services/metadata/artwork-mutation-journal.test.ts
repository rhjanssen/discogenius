import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { before, beforeEach, after, test } from "node:test";
import { createHash } from "node:crypto";
import * as jpeg from "jpeg-js";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";

const {tempDir} = prepareActiveSchemaEnv("artwork-mutation-journal");
const folder = path.join(tempDir,"library"),destination = path.join(folder,"cover.jpg"),staged = path.join(folder,"new.tmp");
const scope = {coverEntity:"Album" as const,entityId:"journal-album",coverType:"cover"};
const image = (color:number) => Buffer.from(jpeg.encode({width:80,height:80,data:Buffer.alloc(80*80*4,color)},95).data);
const previous = image(60),replacement = image(180);
const hash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let journal: typeof import("./artwork-mutation-journal.js").ArtworkMutationJournal;
let fileId: number;

before(async () => {
  database = await openActiveSchemaDb();
  journal = (await import("./artwork-mutation-journal.js")).ArtworkMutationJournal;
});
beforeEach(() => {
  for (const table of ["ArtworkMutationJournal","ArtworkLibraryLinks","ArtworkSources","FileMutationJournal","LibraryCleanupJournal","MetadataFiles"])
    database.db.prepare(`DELETE FROM ${table}`).run();
  fs.rmSync(folder,{recursive:true,force:true});fs.mkdirSync(folder);
  fs.writeFileSync(destination,previous);fs.writeFileSync(staged,replacement);
  fileId = Number(database.db.prepare(`INSERT INTO MetadataFiles
    (artist_id,file_path,relative_path,library_root,extension,type,file_type,canonical_release_group_mbid)
    VALUES ('artist',?,'cover.jpg',?,'jpg','AlbumImage','cover','journal-album')`).run(destination,folder).lastInsertRowid);
  database.db.prepare(`INSERT INTO ArtworkSources(cover_entity,entity_id,cover_type,source_url,preference,content_hash)
    VALUES ('Album','journal-album','cover','https://example.com/new.jpg','canonical',?)`).run(hash(replacement));
  database.db.prepare(`INSERT INTO ArtworkLibraryLinks(cover_entity,entity_id,cover_type,file_path,content_hash,metadata_file_id)
    VALUES ('Album','journal-album','cover',?,?,?)`).run(destination,hash(previous),fileId);
});
after(() => closeActiveSchemaDb(database.dbModule,tempDir));
const prepare = () => database.dbModule.withSqliteWriteGate(() => journal.prepare(scope,destination,staged),"fixture artwork intent");
const reopen = () => { database.dbModule.closeDatabase();database.dbModule.initDatabase(); };
const recover = async () => (await import("../mediafiles/file-mutation-journal.js")).FileMutationJournal.recoverPending();

test("an unpublished artwork intent restores no bytes and removes only its staging file",async () => {
  await prepare();reopen();assert.deepEqual(await recover(),[]);
  assert.deepEqual(fs.readFileSync(destination),previous);
  assert.deepEqual(fs.readdirSync(folder),["cover.jpg"]);
  assert.equal(journal.hasPending(),false);
});

test("pending artwork recovery blocks further disk commands and restores the previous tracked image",async () => {
  const id=await prepare();journal.publish(id);
  const {CommandManager}=await import("../commands/command.js");
  assert.equal(CommandManager.canStartCommand("RetagFiles",{ids:[1]}).canStart,false);
  reopen();assert.deepEqual(await recover(),[]);
  assert.deepEqual(fs.readFileSync(destination),previous);
  const link = database.db.prepare("SELECT metadata_file_id FROM ArtworkLibraryLinks WHERE file_path=?").get(destination) as {metadata_file_id:number};
  assert.equal(link.metadata_file_id,fileId);
  assert.equal(CommandManager.canStartCommand("RetagFiles",{ids:[1]}).canStart,true);
});

test("a committed replacement retains the new image and removes its verified previous copy",async () => {
  const id=await prepare();journal.publish(id);
  database.db.transaction(() => {
    database.db.prepare("UPDATE ArtworkLibraryLinks SET content_hash=? WHERE file_path=?").run(hash(replacement),destination);
    journal.markCommitted(id);
  })();
  reopen();assert.deepEqual(await recover(),[]);
  assert.deepEqual(fs.readFileSync(destination),replacement);
  assert.deepEqual(fs.readdirSync(folder),["cover.jpg"]);
});

test("committed artwork recovery preserves both versions when canonical owner changes",async () => {
  const id = await prepare();
  journal.publish(id);
  database.db.transaction(() => {
    database.db.prepare("UPDATE ArtworkLibraryLinks SET content_hash=? WHERE file_path=?").run(hash(replacement),destination);
    journal.markCommitted(id);
  })();
  database.db.prepare("UPDATE MetadataFiles SET canonical_release_group_mbid='another-album' WHERE id=?").run(fileId);
  reopen();
  assert.match((await recover())[0],/no matching library link/);
  const intent = database.db.prepare("SELECT backup_path FROM ArtworkMutationJournal WHERE id=?").get(id) as {backup_path:string};
  assert.deepEqual(fs.readFileSync(intent.backup_path),previous);
  assert.deepEqual(fs.readFileSync(destination),replacement);
  assert.equal(journal.hasPending(),true);
  // Isolated: one bad intent never parks every library command.
  assert.equal(journal.hasBlocking(),false);
  const {CommandManager}=await import("../commands/command.js");
  assert.equal(CommandManager.canStartCommand("RetagFiles",{ids:[1]}).canStart,true);
  // It still guards its own destination.
  fs.writeFileSync(staged,image(120));
  await assert.rejects(async () => database.dbModule.withSqliteWriteGate(() => journal.prepare(scope,destination,staged),"second intent"),/still needs recovery/);
});

test("uncommitted newly created artwork disappears on recovery without removing a previous image",async () => {
  fs.unlinkSync(destination);
  const id=await prepare();journal.publish(id);
  reopen();assert.deepEqual(await recover(),[]);
  assert.deepEqual(fs.readdirSync(folder),[]);
});

test("a committed image that has moved on leaves nothing to recover",async () => {
  fs.unlinkSync(destination);
  const id=await prepare();journal.publish(id);
  database.db.prepare("UPDATE ArtworkMutationJournal SET phase='committed' WHERE id=?").run(id);
  fs.renameSync(destination,path.join(folder,"album-cover.jpg"));
  reopen();assert.deepEqual(await recover(),[]);
  assert.equal(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id),undefined);
  assert.deepEqual(fs.readdirSync(folder),["album-cover.jpg"]);
});

test("external replacement with identical bytes is preserved and leaves actionable recovery evidence",async () => {
  const id=await prepare();journal.publish(id);
  const external=path.join(folder,"external.jpg");fs.writeFileSync(external,replacement);fs.renameSync(external,destination);
  reopen();const errors=await recover();assert.equal(errors.length,1);assert.match(errors[0],/destination changed/);
  assert.deepEqual(fs.readFileSync(destination),replacement);
  const row=database.db.prepare("SELECT backup_path,recovery_error FROM ArtworkMutationJournal WHERE id=?").get(id) as {backup_path:string;recovery_error:string};
  assert.deepEqual(fs.readFileSync(row.backup_path),previous);assert.match(row.recovery_error,/destination changed/);
  const {collectHealthDiagnosticsSnapshot}=await import("../commands/health.js");
  const health=collectHealthDiagnosticsSnapshot();
  const check=health.issues.find(check => check.scope === "files.recovery");
  assert.equal(check?.status,"warning","one image stops no task");assert.match(check!.message,/One image in the library was changed/);
});

test("a set-aside entry that fails again is retired: replacement artwork is queued for our image, an external image is kept",async () => {
  const {listArtworkMaterializeFollowUps,discardArtworkMaterializeFollowUps}=await import("./artwork-materialize-followup.js");
  discardArtworkMaterializeFollowUps(destination);
  const id=await prepare();journal.publish(id);
  database.db.prepare("UPDATE MetadataFiles SET artist_id='external-owner' WHERE id=?").run(fileId);
  reopen();assert.equal((await recover()).length,1,"first failure only sets the entry aside");
  assert.ok(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id));
  const errors=await recover();assert.ok(errors.length>=1);
  assert.equal(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id),undefined);
  assert.deepEqual(listArtworkMaterializeFollowUps().filter(f => f.outputPath === destination).map(f => f.coverTypes),[["cover"]]);
  assert.deepEqual(fs.readFileSync(destination),replacement,"retiring touches no image");
  discardArtworkMaterializeFollowUps(destination);
});

test("retiring a set-aside entry while SQLite is busy defers quietly and settles on the next pass",async () => {
  const {discardArtworkMaterializeFollowUps}=await import("./artwork-materialize-followup.js");
  discardArtworkMaterializeFollowUps(destination);
  const id=await prepare();journal.publish(id);
  database.db.prepare("UPDATE MetadataFiles SET artist_id='external-owner' WHERE id=?").run(fileId);
  reopen();assert.equal((await recover()).length,1,"first failure only sets the entry aside");
  // Every retirement DELETE loses to another writer for the whole retry bound.
  database.db.exec("CREATE TRIGGER busy_retire BEFORE DELETE ON ArtworkMutationJournal BEGIN SELECT RAISE(ABORT,'database is locked'); END");
  let errors:string[];
  try { errors=await recover(); } finally { database.db.exec("DROP TRIGGER busy_retire"); }
  assert.deepEqual(errors.filter(error => /locked/.test(error)),[],"a busy retirement is not an operator problem");
  assert.ok(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id));
  await recover();
  assert.equal(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id),undefined);
  discardArtworkMaterializeFollowUps(destination);
});

test("a set-aside entry whose next attempt is only SQLite-busy is left untouched, not retired",async () => {
  const {listArtworkMaterializeFollowUps,discardArtworkMaterializeFollowUps}=await import("./artwork-materialize-followup.js");
  discardArtworkMaterializeFollowUps(destination);
  const id=await prepare();journal.publish(id);
  database.db.prepare("UPDATE MetadataFiles SET artist_id='external-owner' WHERE id=?").run(fileId);
  reopen();assert.equal((await recover()).length,1,"first failure only sets the entry aside");
  // Ownership is back, so this pass only loses the settling DELETE to another writer.
  database.db.prepare("UPDATE MetadataFiles SET artist_id='artist' WHERE id=?").run(fileId);
  database.db.exec("CREATE TRIGGER busy_settle BEFORE DELETE ON ArtworkMutationJournal BEGIN SELECT RAISE(ABORT,'database is locked'); END");
  let errors:string[];
  try { errors=await recover(); } finally { database.db.exec("DROP TRIGGER busy_settle"); }
  assert.deepEqual(errors,[]);
  assert.ok(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id),"the entry stays for the next pass");
  assert.deepEqual(listArtworkMaterializeFollowUps().filter(f => f.outputPath === destination),[],"no replacement artwork is fetched");
  assert.equal(fs.existsSync(path.join(process.env.DISCOGENIUS_CONFIG_DIR ?? "","artwork-set-aside",`${id}.json`)),false,"the entry is not retired");
  assert.deepEqual(fs.readFileSync(destination),previous,"the previous image is restored");
  assert.deepEqual(await recover(),[]);
  assert.equal(database.db.prepare("SELECT 1 FROM ArtworkMutationJournal WHERE id=?").get(id),undefined,"it settles normally once the writer is free");
});

for (const column of ["canonical_release_mbid","artist_id"]) test(`changed ${column} ownership refuses rollback and preserves both image versions`,async () => {
  const id=await prepare();journal.publish(id);
  database.db.prepare(`UPDATE MetadataFiles SET ${column}='external-owner' WHERE id=?`).run(fileId);
  reopen();assert.match((await recover())[0],/ownership changed/);
  const row=database.db.prepare("SELECT backup_path FROM ArtworkMutationJournal WHERE id=?").get(id) as {backup_path:string};
  assert.deepEqual(fs.readFileSync(row.backup_path),previous);assert.deepEqual(fs.readFileSync(destination),replacement);
});

test("a newer catalogue source does not prevent file rollback or get reverted during recovery",async () => {
  const id=await prepare();journal.publish(id);
  database.db.prepare("UPDATE ArtworkSources SET source_url='https://example.com/newer.jpg' WHERE entity_id='journal-album'").run();
  reopen();assert.deepEqual(await recover(),[]);
  assert.deepEqual(fs.readFileSync(destination),previous);
  const source=database.db.prepare("SELECT source_url FROM ArtworkSources WHERE entity_id='journal-album'").get() as {source_url:string};
  assert.equal(source.source_url,"https://example.com/newer.jpg");
});

test("altered recovery copies are not discarded or copied over the selected image",async () => {
  const id=await prepare();journal.publish(id);
  const row=database.db.prepare("SELECT backup_path FROM ArtworkMutationJournal WHERE id=?").get(id) as {backup_path:string};
  fs.writeFileSync(row.backup_path,"externally edited artwork");
  reopen();assert.match((await recover())[0],/backup changed/);
  assert.equal(fs.readFileSync(row.backup_path,"utf8"),"externally edited artwork");
  assert.deepEqual(fs.readFileSync(destination),replacement);
});

test("publication refuses a file ownership change since intent",async () => {
  const id=await prepare();database.db.prepare("UPDATE MetadataFiles SET canonical_release_mbid='new-edition' WHERE id=?").run(fileId);
  assert.throws(() => journal.publish(id),/ownership changed/);
  assert.deepEqual(fs.readFileSync(destination),previous);assert.deepEqual(fs.readFileSync(staged),replacement);
});

for (const phase of ["before-publication","after-backup","before-provenance-commit","after-provenance-commit"]) {
  test(`real process exit ${phase} recovers selected artwork and its exact ownership`,async () => {
    // Exercise the production materializer, not a simulated file copy. A child
    // exiting with an open SQLite transaction must roll its provenance back.
    const sourceRun=import.meta.url.endsWith(".ts"),extension=sourceRun ? "ts" : "js";
    const journalUrl=new URL(`./artwork-mutation-journal.${extension}`,import.meta.url);
    const materializerUrl=new URL(`./media-cover-materialization.${extension}`,import.meta.url);
    const imageUrl=new URL(`./media-cover-image.${extension}`,import.meta.url);
    const dbUrl=new URL(`../../database.${extension}`,import.meta.url);
    const child=spawnSync(process.execPath,[...(sourceRun ? ["--import","tsx"] : []),"--input-type=module","-e",`
      import fs from 'node:fs';
      const {initDatabase}=await import(${JSON.stringify(dbUrl.href)});initDatabase();
      const {ArtworkMutationJournal}=await import(${JSON.stringify(journalUrl.href)});
      const {setArtworkHttpFetcher}=await import(${JSON.stringify(imageUrl.href)});
      const {materializeMediaCoverToFile}=await import(${JSON.stringify(materializerUrl.href)});
      setArtworkHttpFetcher(async(url)=>({url:new URL(url),response:new Response(Buffer.from(${JSON.stringify(replacement.toString("base64"))},'base64'),{headers:{'content-type':'image/jpeg'}})}));
      const phase=${JSON.stringify(phase)};
      if(phase==='before-publication') ArtworkMutationJournal.publish=()=>process.exit(73);
      if(phase==='after-backup') fs.renameSync=()=>process.exit(73);
      if(phase==='before-provenance-commit') ArtworkMutationJournal.markCommitted=()=>process.exit(73);
      if(phase==='after-provenance-commit') ArtworkMutationJournal.recoverOneSync=()=>process.exit(73);
      await materializeMediaCoverToFile({...${JSON.stringify(scope)},outputPath:${JSON.stringify(destination)}});
      process.exit(74);
    `],{env:process.env,encoding:"utf8",windowsHide:true,timeout:30_000});
    assert.equal(child.status,73,child.stderr);
    reopen();assert.deepEqual(await recover(),[]);
    const committed=phase === "after-provenance-commit";
    assert.deepEqual(fs.readFileSync(destination),committed ? replacement : previous);
    const row=database.db.prepare("SELECT content_hash,metadata_file_id FROM ArtworkLibraryLinks WHERE file_path=?").get(destination) as {content_hash:string;metadata_file_id:number};
    assert.equal(row.content_hash,hash(committed ? replacement : previous));assert.equal(row.metadata_file_id,fileId);
    assert.deepEqual(fs.readdirSync(folder),["cover.jpg","new.tmp"],"The unrelated caller staging fixture remains untouched");
    assert.equal(journal.hasPending(),false);
  });
}

test("failed local-only artwork publication restores the old image without fetching",async () => {
  const {syncCachedMediaCoverToFile}=await import("./media-cover-service.js");
  // A tracked master in another folder supplies this local-only copy.
  const master=path.join(tempDir,"master.jpg");fs.writeFileSync(master,replacement);
  database.db.prepare(`INSERT INTO ArtworkLibraryLinks(cover_entity,entity_id,cover_type,file_path,content_hash)
    VALUES ('Album','journal-album','cover',?,?)`).run(master,hash(replacement));
  database.db.exec("CREATE TRIGGER reject_art_link BEFORE UPDATE ON ArtworkLibraryLinks BEGIN SELECT RAISE(ABORT,'fixture artwork provenance failure'); END");
  const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{throw new Error("Local copy cannot fetch");};
  try {
    assert.throws(() => syncCachedMediaCoverToFile({...scope,outputPath:destination}),/fixture artwork provenance failure/);
    assert.deepEqual(fs.readFileSync(destination),previous);assert.equal(journal.hasPending(),false);
    assert.deepEqual(fs.readdirSync(folder),["cover.jpg","new.tmp"]);
  } finally {database.db.exec("DROP TRIGGER reject_art_link");globalThis.fetch=originalFetch;fs.rmSync(master,{force:true});}
});

test("a restore that loses SQLite to another writer leaves no recovery error and the executor sweep settles it",async () => {
  const id=await prepare();journal.publish(id);
  const Database=(await import("better-sqlite3")).default;
  const other=new Database(process.env.DB_PATH!);
  other.pragma("busy_timeout = 0");
  other.exec("BEGIN IMMEDIATE");
  try {
    // The owner's restore path: files are put back, the row cannot be deleted.
    assert.throws(() => journal.recoverOneSync(id),(error:unknown) => database.dbModule.isSqliteBusyError(error));
  } finally { other.exec("ROLLBACK");other.close(); }
  assert.deepEqual(fs.readFileSync(destination),previous);
  const row=database.db.prepare("SELECT recovery_error FROM ArtworkMutationJournal WHERE id=?").get(id) as {recovery_error:string|null};
  assert.equal(row.recovery_error,null,"a busy database is not an operator problem");
  const {CommandManager}=await import("../commands/command.js");
  assert.equal(CommandManager.canStartCommand("ImportDownload",{}).canStart,false);
  const {recoverAbandonedFileMutations}=await import("../commands/command-executor.js");
  // A fresh intent may still belong to a live commit; the sweep leaves it.
  assert.deepEqual(await recoverAbandonedFileMutations(),[]);
  assert.equal(journal.hasPending(),true);
  database.db.prepare("UPDATE ArtworkMutationJournal SET created_at=datetime('now','-10 minutes') WHERE id=?").run(id);
  assert.deepEqual(await recoverAbandonedFileMutations(),[]);
  assert.equal(journal.hasPending(),false);
  assert.equal(CommandManager.canStartCommand("ImportDownload",{}).canStart,true);
});

test("the executor sweep retries an intent its owner abandoned with a busy error",async () => {
  const id=await prepare();journal.publish(id);
  // Live state of 2026-10-27: restored files, row kept with the old busy error.
  fs.renameSync(path.join(folder,`.discogenius-artwork-${id}.previous`),destination);
  database.db.prepare("UPDATE ArtworkMutationJournal SET recovery_error='database is locked' WHERE id=?").run(id);
  const {recoverAbandonedFileMutations}=await import("../commands/command-executor.js");
  assert.deepEqual(await recoverAbandonedFileMutations(),[]);
  assert.equal(journal.hasPending(),false);
  assert.deepEqual(fs.readFileSync(destination),previous);
  assert.deepEqual(fs.readdirSync(folder),["cover.jpg"]);
});
