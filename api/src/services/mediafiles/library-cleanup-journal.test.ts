import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import type { CommandHandlerContext } from "../commands/handlers/handler-context.js";
import type { CommandModelOf } from "../commands/command-model.js";

const {tempDir}=prepareActiveSchemaEnv("library-cleanup-journal");
let database:Awaited<ReturnType<typeof openActiveSchemaDb>>;
let journal:typeof import("./library-cleanup-journal.js").LibraryCleanupJournal;
let config:typeof import("../config/config.js");
let queue:typeof import("../commands/command-queue-manager.js");
let root:string,file:string,inventoryId:number;
const ctx:CommandHandlerContext={updateCommandDescription:()=>{},formatArtistPhaseDescription:()=>"",formatWorkflowCommandLabel:()=>"",
    resolveArtistLabel:()=>"",yieldToEventLoop:()=>new Promise(resolve=>setImmediate(resolve))};

before(async()=>{
    database=await openActiveSchemaDb(); journal=(await import("./library-cleanup-journal.js")).LibraryCleanupJournal;
    config=await import("../config/config.js"); queue=await import("../commands/command-queue-manager.js");
});
beforeEach(async()=>{
    for(const table of ["LibraryCleanupJournal","FileMutationJournal","commands","MetadataFiles","LyricFiles","ExtraFiles","TrackFiles","UnmappedFiles"])
        database.db.prepare(`DELETE FROM ${table}`).run();
    root=fs.mkdtempSync(path.join(tempDir,"root-")); file=path.join(root,"leftover.json"); fs.writeFileSync(file,"original leftover");
    const cfg=config.readConfig(); cfg.path.music_path=root; cfg.path.spatial_path=path.join(root,"spatial"); cfg.path.video_path=path.join(root,"videos");
    fs.mkdirSync(cfg.path.spatial_path); fs.mkdirSync(cfg.path.video_path); config.writeConfig(cfg);
    inventoryId=queue.CommandQueueManager.push(queue.CommandNames.RescanFolders,{});
    const scan=await import("../commands/scan-work.js"),inventory=await import("../commands/root-inventory-work.js"),outcome=await import("../commands/command-context.js");
    for(let unit=0;unit<20;unit++){
        const job=queue.CommandQueueManager.claimForExecution(inventoryId,"cleanup-test",60_000)! as CommandModelOf<"RescanFolders">;
        try {
            await scan.runScanWorkUnit(job,()=>[],async()=>{throw new Error("No artists in fixture");},async()=>{await inventory.runRootInventoryWorkUnit(job,ctx);return 0;});
            assert.equal(queue.CommandQueueManager.complete(job.id,job.worker_id!),true);return;
        }catch(error){assert.equal(await outcome.persistCommandOutcome(job,error),"requeued");}
    }
    throw new Error("Fixture inventory did not settle");
});
afterEach(()=>{database.db.prepare("DELETE FROM LibraryCleanupJournal").run();fs.rmSync(root,{recursive:true,force:true});});
after(()=>closeActiveSchemaDb(database.dbModule,tempDir));
const prepare=()=>journal.prepare({inventoryCommandId:inventoryId,filePath:file,rootPath:root});
const review=()=>Number(database.db.prepare(`INSERT INTO UnmappedFiles(file_path,relative_path,filename,extension,library_root,file_size,ignored)
    VALUES (?,'leftover.json','leftover.json','json','music',17,1)`).run(file).lastInsertRowid);

test("cleanup staging survives restart and history removal, restoring uncommitted bytes",async()=>{
    const id=await prepare();journal.stage(id);
    const {FileMutationJournal}=await import("./file-mutation-journal.js");
    assert.equal(FileMutationJournal.hasPending(),true);
    const {CommandManager}=await import("../commands/command.js");
    assert.equal(CommandManager.canStartCommand("RetagFiles",{ids:[1]}).canStart,false);
    database.db.prepare("DELETE FROM commands WHERE id=?").run(inventoryId);
    database.dbModule.closeDatabase();database.dbModule.initDatabase();
    assert.deepEqual(await FileMutationJournal.recoverPending(),[]);
    assert.equal(fs.readFileSync(file,"utf8"),"original leftover");assert.equal(FileMutationJournal.hasPending(),false);
});

test("an abruptly exited real cleanup process leaves recoverable intent and exact original bytes",async()=>{
    const sourceRun=import.meta.url.endsWith(".ts");
    const extension=sourceRun ? "ts" : "js";
    const moduleUrl=new URL(`./library-cleanup-journal.${extension}`,import.meta.url);
    assert.equal(fs.existsSync(fileURLToPath(moduleUrl)),true);
    const dbUrl=new URL(`../../database.${extension}`,moduleUrl);
    const child=spawnSync(process.execPath,[...(sourceRun ? ["--import","tsx"] : []),"--input-type=module","-e",`
        const {initDatabase}=await import(${JSON.stringify(dbUrl.href)});initDatabase();
        const {LibraryCleanupJournal}=await import(${JSON.stringify(moduleUrl.href)});
        const id=await LibraryCleanupJournal.prepare(${JSON.stringify({inventoryCommandId:inventoryId,filePath:file,rootPath:root})});
        LibraryCleanupJournal.stage(id);process.exit(73);
    `],{env:process.env,encoding:"utf8",windowsHide:true,timeout:30_000});
    assert.equal(child.status,73,child.stderr);
    assert.equal(fs.existsSync(file),false);assert.equal(journal.hasPending(),true);
    database.dbModule.closeDatabase();database.dbModule.initDatabase();
    const {FileMutationJournal}=await import("./file-mutation-journal.js");
    assert.deepEqual(await FileMutationJournal.recoverPending(),[]);
    assert.equal(fs.readFileSync(file,"utf8"),"original leftover");assert.equal(journal.hasPending(),false);
});

test("cleanup protects existing review media unless its exact disposition is explicit",async()=>{
    const id=review();await assert.rejects(prepare(),/ownership changed/);
    const intent=await journal.prepare({inventoryCommandId:inventoryId,filePath:file,rootPath:root,discardReviewId:id});
    const staged=journal.stage(intent);await journal.commit(intent);
    assert.equal(database.db.prepare("SELECT id FROM UnmappedFiles WHERE id=?").get(id),undefined);
    database.dbModule.closeDatabase();database.dbModule.initDatabase();
    assert.deepEqual(await journal.recoverPending(),[]);assert.equal(fs.existsSync(staged),false);assert.equal(fs.existsSync(file),false);
});

test("cleanup can remove an unresolved leftover sidecar after ownership cannot be settled",async()=>{
    for(const name of ["cover.jpg","Unknown.lrc","backdrop.jpg","logo.png"]){
        const sidecar=path.join(root,name);fs.writeFileSync(sidecar,"original sidecar");
        const intent=await journal.prepare({inventoryCommandId:inventoryId,filePath:sidecar,rootPath:root});
        const staged=journal.stage(intent);await journal.commit(intent);
        await journal.recoverOne(intent);
        assert.equal(fs.existsSync(staged),false);
        assert.equal(fs.existsSync(sidecar),false);
    }
    assert.equal(journal.hasPending(),false);
});
test("cleanup protects every media extension already recognized by artist scans",async()=>{
    for(const extension of ["ape","mp2","webm","ts"]){
        const media=path.join(root,`unidentified.${extension}`);fs.writeFileSync(media,"pending identification");
        await assert.rejects(journal.prepare({inventoryCommandId:inventoryId,filePath:media,rootPath:root}),/Applicable media/);
        assert.equal(fs.existsSync(media),true);
    }
});

test("a failed review deletion commit restores bytes and the ignored review identity",async()=>{
    const id=review();const intent=await journal.prepare({inventoryCommandId:inventoryId,filePath:file,rootPath:root,discardReviewId:id});journal.stage(intent);
    database.db.exec("CREATE TRIGGER fail_cleanup_review BEFORE DELETE ON UnmappedFiles BEGIN SELECT RAISE(ABORT,'cleanup commit fault'); END;");
    try{await assert.rejects(journal.commit(intent),/cleanup commit fault/);}finally{database.db.exec("DROP TRIGGER fail_cleanup_review");}
    await journal.recoverOne(intent);assert.equal(fs.readFileSync(file,"utf8"),"original leftover");
    assert.equal((database.db.prepare("SELECT ignored FROM UnmappedFiles WHERE id=?").get(id) as {ignored:number}).ignored,1);
});

test("a concurrent file ownership claim prevents cleanup and remains after restoration",async()=>{
    const intent=await prepare();
    database.db.prepare(`INSERT INTO TrackFiles(file_path,filename,relative_path,library_root,extension,file_type)
        VALUES (?,'leftover.json','leftover.json',?,'json','track')`).run(file,root);
    assert.throws(()=>journal.stage(intent),/ownership changed/);await journal.recoverOne(intent);
    assert.equal(fs.existsSync(file),true);assert.ok(database.db.prepare("SELECT id FROM TrackFiles WHERE file_path=?").get(file));
});

test("settings changes between staging and commit preserve the staged file",async()=>{
    const intent=await prepare();journal.stage(intent);const cfg=config.readConfig();cfg.naming.artist_folder="changed";
    // Naming is not a scan setting. Change a path that invalidates inventory.
    cfg.path.video_path=path.join(root,"new-video-root");fs.mkdirSync(cfg.path.video_path);config.writeConfig(cfg);
    await assert.rejects(journal.commit(intent),/settings changed since/);
    await journal.recoverOne(intent);assert.equal(fs.readFileSync(file,"utf8"),"original leftover");
});

test("replacing any inventoried root blocks cleanup, including unused roots",async()=>{
    const intent=await prepare(),spatial=config.Config.getSpatialPath(),saved=spatial+"-saved";
    fs.renameSync(spatial,saved);fs.mkdirSync(spatial);
    try{assert.throws(()=>journal.stage(intent),/was replaced after the last scan/);}finally{fs.rmdirSync(spatial);fs.renameSync(saved,spatial);}
    await journal.recoverOne(intent);assert.equal(fs.existsSync(file),true);
});

test("new applicable media without a review row cannot be treated as junk",async()=>{
    const media=path.join(root,"new.wav");fs.writeFileSync(media,"new media");
    await assert.rejects(journal.prepare({inventoryCommandId:inventoryId,filePath:media,rootPath:root}),/identified or registered/);
});

test("cleanup cannot select rewrite temporaries or reserved system folders",async()=>{
    for(const reserved of [path.join(root,".discogenius-tags-12345678-1234-1234-1234-123456789abc.flac"),path.join(root,".zfs","leftover.json")]){
        fs.mkdirSync(path.dirname(reserved),{recursive:true});fs.writeFileSync(reserved,"protected");
        await assert.rejects(journal.prepare({inventoryCommandId:inventoryId,filePath:reserved,rootPath:root}),/reserved or active rewrite/);
    }
});

test("an interrupted cleanup cannot overwrite a recreated source",async()=>{
    const intent=await prepare(),staged=journal.stage(intent);fs.writeFileSync(file,"external replacement");
    await assert.rejects(journal.recoverOne(intent),/source was replaced/);
    assert.equal(fs.readFileSync(file,"utf8"),"external replacement");assert.equal(fs.readFileSync(staged,"utf8"),"original leftover");
    assert.equal(journal.hasPending(),false);
});

test("cleanup preview uses candidates captured by the completed root inventory",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const preview=previewLibraryCleanup(inventoryId);
    assert.deepEqual(preview.entries,[{path:file,rootPath:root,reason:"unowned",eligible:true}]);
    assert.equal(preview.nextCursor,null);
    assert.equal(fs.readFileSync(file,"utf8"),"original leftover");
});
test("cleanup preview refuses incomplete or legacy candidate inventories",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    database.db.prepare("UPDATE commands SET status='started' WHERE id=?").run(inventoryId);
    assert.throws(()=>previewLibraryCleanup(inventoryId),/scan did not finish/);
    database.db.prepare("UPDATE commands SET status='completed' WHERE id=?").run(inventoryId);
    const command=queue.CommandQueueManager.get(inventoryId)!;
    delete (command.payload as any).rootInventory.cleanupPlanVersion;
    database.db.prepare("UPDATE commands SET payload=? WHERE id=?").run(JSON.stringify(command.payload),inventoryId);
    assert.throws(()=>previewLibraryCleanup(inventoryId),/fresh witnessed candidate inventory/);
});
test("cleanup preview rechecks newly claimed review paths and changed physical files",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    fs.writeFileSync(file,"changed size and bytes after inventory");
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].reason,"file_changed");
    review();
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].reason,"now_owned_or_reviewed");
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].eligible,false);
});
test("cleanup preview invalidates when the scan configuration changes",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const cfg=config.readConfig();cfg.metadata.album_cover_name="different.jpg";config.writeConfig(cfg);
    assert.throws(()=>previewLibraryCleanup(inventoryId),/metadata settings changed since/);
});
test("cleanup preview survives a change of what is monitored or downloaded",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const cfg=config.readConfig();cfg.filtering.include_live=!cfg.filtering.include_live;config.writeConfig(cfg);
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].eligible,true);
});
test("a library folder that was not there during the scan does not block the others",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const payload=queue.CommandQueueManager.get(inventoryId)!.payload as any,videos=config.readConfig().path.video_path;
    payload.rootInventory.missingRoots=[path.resolve(videos)];payload.rootInventory.rootIdentities[2]=null;
    database.db.prepare("UPDATE commands SET payload=? WHERE id=?").run(JSON.stringify(payload),inventoryId);
    fs.rmdirSync(videos);
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].eligible,true);
    await assert.rejects(journal.prepare({inventoryCommandId:inventoryId,filePath:path.join(videos,"x.json"),rootPath:videos}),/was not available/);
});
test("candidate collection protects review companions and reports unresolved metadata",async()=>{
    const {recordCleanupCandidate}=await import("./library-cleanup-plan.js");
    const media=path.join(root,"Unknown.flac"),lyric=path.join(root,"Unknown.lrc"),cover=path.join(root,config.readConfig().metadata.album_cover_name || "cover.jpg");
    fs.writeFileSync(media,"unidentified audio");fs.writeFileSync(lyric,"lyrics");fs.writeFileSync(cover,"image");
    database.db.prepare("INSERT INTO UnmappedFiles(file_path,relative_path,library_root,filename,extension,ignored) VALUES (?,'Unknown.flac',?,'Unknown.flac','flac',1)").run(media,root);
    const siblings=[media,lyric,cover];
    await recordCleanupCandidate(inventoryId,media,root,siblings,()=>{});
    await recordCleanupCandidate(inventoryId,lyric,root,siblings,()=>{});
    await recordCleanupCandidate(inventoryId,cover,root,[cover],()=>{});
    assert.deepEqual(database.db.prepare("SELECT file_path,reason FROM LibraryCleanupCandidates WHERE file_path<>? ORDER BY file_path").all(file),
        [{file_path:lyric,reason:"review_sidecar"},{file_path:cover,reason:"unresolved_sidecar"}]);
    assert.equal(fs.readFileSync(media,"utf8"),"unidentified audio");
});
test("cleanup never offers a playlist file for removal",async()=>{
    const {recordCleanupCandidate}=await import("./library-cleanup-plan.js");
    const playlist=path.join(root,"Playlists","Road trip.m3u8");
    fs.mkdirSync(path.dirname(playlist),{recursive:true});fs.writeFileSync(playlist,"#EXTM3U\n");
    await recordCleanupCandidate(inventoryId,playlist,root,[playlist],()=>{});
    assert.equal(database.db.prepare("SELECT COUNT(*) FROM LibraryCleanupCandidates WHERE file_path=?").pluck().get(playlist),0);
});
test("cleanup keeps music that cannot be imported, also when an earlier scan listed it",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const song=path.join(root,"Rip.wv");fs.renameSync(file,song);
    database.db.prepare("UPDATE LibraryCleanupCandidates SET file_path=?,reason='unowned' WHERE file_path=?").run(song,file);
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].eligible,false);
    await assert.rejects(journal.prepare({inventoryCommandId:inventoryId,filePath:song,rootPath:root}),/Applicable media/);
    assert.equal(fs.existsSync(song),true);
});
test("cleanup preview is bounded by a stable path cursor and cascades with inventory history",async()=>{
    const {recordCleanupCandidate,previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const extra=path.join(root,"another.json");fs.writeFileSync(extra,"extra");
    await recordCleanupCandidate(inventoryId,extra,root,[extra],()=>{});
    const first=previewLibraryCleanup(inventoryId,{limit:1}),second=previewLibraryCleanup(inventoryId,{limit:1,afterPath:first.nextCursor!});
    assert.equal(first.entries.length,1);assert.equal(second.entries.length,1);
    assert.notEqual(first.entries[0].path,second.entries[0].path);assert.equal(second.nextCursor,null);
    assert.throws(()=>previewLibraryCleanup(inventoryId,{limit:101}),/Invalid cleanup preview/);
    database.db.prepare("DELETE FROM commands WHERE id=?").run(inventoryId);
    assert.equal((database.db.prepare("SELECT COUNT(*) AS n FROM LibraryCleanupCandidates").get() as {n:number}).n,0);
});
test("cleanup preview rejects candidates from a root outside the current witnessed inventory",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    database.db.prepare("UPDATE LibraryCleanupCandidates SET root_path=? WHERE inventory_command_id=?").run(path.dirname(root),inventoryId);
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].reason,"outside_current_roots");
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].eligible,false);
});
test("cleanup preview HTTP validates selectors and exposes only witnessed read-only plans",async()=>{
    const express=(await import("express")).default,router=(await import("../../routes/library-files.js")).default;
    const app=express();app.use("/files",router);
    const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
    try {
        const address=server.address() as {port:number},base=`http://127.0.0.1:${address.port}/files/cleanup/preview`;
        assert.equal((await fetch(base)).status,400);
        assert.equal((await fetch(base+`?inventoryCommandId=${inventoryId}&limit=101`)).status,400);
        assert.equal((await fetch(base+`?inventoryCommandId=${inventoryId+1}`)).status,409);
        const response=await fetch(base+`?inventoryCommandId=${inventoryId}&limit=1`);
        assert.equal(response.status,200);assert.equal((await response.json() as {entries:unknown[]}).entries.length,1);
        assert.equal(fs.readFileSync(file,"utf8"),"original leftover");
    } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error ? reject(error) : resolve()));}
});

async function cleanupJob(pruneEmptyFolders=false) {
    const id=queue.CommandQueueManager.push(queue.CommandNames.CleanupLibrary,{inventoryCommandId:inventoryId,pruneEmptyFolders});
    return queue.CommandQueueManager.claimForExecution(id,"cleanup-test",60_000)! as CommandModelOf<"CleanupLibrary">;
}

test("queued cleanup commits its exact outcome and cursor and never removes a replacement on retry",async()=>{
    const {runCleanupWorkUnit}=await import("../commands/cleanup-work.js");
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const job=await cleanupJob();await runCleanupWorkUnit(job,ctx);
    assert.equal(fs.existsSync(file),false);assert.equal(journal.hasPending(),false);
    const persisted=queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">;
    assert.equal(persisted.payload.cleanupCursor,file);assert.equal(persisted.payload.cleanupStats?.deleted,1);
    assert.equal((database.db.prepare("SELECT status FROM LibraryCleanupResults WHERE file_path=?").get(file) as {status:string}).status,"deleted");
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].reason,"already_removed");
    await runCleanupWorkUnit(persisted,ctx);
    assert.equal((queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">).payload.cleanupStats?.deleted,1);
    fs.writeFileSync(file,"replacement must survive");
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].reason,"file_changed");
    queue.CommandQueueManager.complete(job.id,job.worker_id!);
    await assert.rejects(runCleanupWorkUnit(await cleanupJob(),ctx),/unresolved or changed paths/);
    assert.equal(fs.readFileSync(file,"utf8"),"replacement must survive");
});

test("queued cleanup restores original bytes when its atomic outcome transaction fails",async()=>{
    const {runCleanupWorkUnit}=await import("../commands/cleanup-work.js");
    const job=await cleanupJob();
    database.db.exec("CREATE TRIGGER fail_cleanup_outcome BEFORE INSERT ON LibraryCleanupResults WHEN NEW.status='deleted' BEGIN SELECT RAISE(ABORT,'outcome fault'); END;");
    try {await assert.rejects(runCleanupWorkUnit(job,ctx),/unresolved or changed paths/);}
    finally {database.db.exec("DROP TRIGGER fail_cleanup_outcome");}
    assert.equal(fs.readFileSync(file,"utf8"),"original leftover");assert.equal(journal.hasPending(),false);
    const stats=(queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">).payload.cleanupStats!;
    assert.equal(stats.deleted,0);assert.equal(stats.refused,1);
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    assert.match(previewLibraryCleanup(inventoryId).entries[0].outcome!.reason,/outcome fault/);
});

test("queued cleanup prunes only witnessed empty parents and preserves the library root and review media",async()=>{
    const {runCleanupWorkUnit}=await import("../commands/cleanup-work.js");
    const {recordCleanupCandidate}=await import("./library-cleanup-plan.js");
    const nested=path.join(root,"Loose","Album","leftover.json");
    fs.mkdirSync(path.dirname(nested),{recursive:true});fs.writeFileSync(nested,"junk");
    await recordCleanupCandidate(inventoryId,nested,root,[nested],()=>{});
    review();
    const job=await cleanupJob(true);await runCleanupWorkUnit(job,ctx);
    assert.equal(fs.existsSync(path.join(root,"Loose")),false);assert.equal(fs.existsSync(root),true);
    assert.equal(fs.readFileSync(file,"utf8"),"original leftover");
    const stats=(queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">).payload.cleanupStats!;
    assert.equal(stats.deleted,1);assert.equal(stats.protected,1);assert.equal(stats.pruned,2);
});

test("queued cleanup refuses changed files and cancellation before touching disk",async()=>{
    const {runCleanupWorkUnit}=await import("../commands/cleanup-work.js");
    fs.writeFileSync(file,"changed after inventory");
    const job=await cleanupJob();await assert.rejects(runCleanupWorkUnit(job,ctx),/unresolved or changed paths/);
    assert.equal(fs.readFileSync(file,"utf8"),"changed after inventory");
    queue.CommandQueueManager.updateState<"CleanupLibrary">(job.id,{workerId:job.worker_id!,payloadPatch:{cancelRequested:true}});
    await assert.rejects(runCleanupWorkUnit(queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">,ctx),/cancellation requested/);
    assert.equal(journal.hasPending(),false);
});

test("cleanup apply HTTP validates policy and only queues work without removing files inline",async()=>{
    const express=(await import("express")).default,router=(await import("../../routes/library-files.js")).default;
    const app=express();app.use(express.json());app.use("/files",router);
    const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
    try {
        const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/files/cleanup/apply`;
        const post=(body:unknown)=>fetch(base,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        for (const body of [{},{inventoryCommandId:0},{inventoryCommandId:inventoryId,pruneEmptyFolders:"true"},
            {inventoryCommandId:inventoryId,filePath:file}]) assert.equal((await post(body)).status,400);
        assert.equal((await post({inventoryCommandId:inventoryId+100})).status,409);
        const response=await post({inventoryCommandId:inventoryId,pruneEmptyFolders:true});assert.equal(response.status,202);
        const {commandId}=await response.json() as {commandId:number};
        const command=queue.CommandQueueManager.get(commandId)! as CommandModelOf<"CleanupLibrary">;
        assert.equal(command.name,"CleanupLibrary");assert.equal(command.status,"queued");assert.equal(command.payload.pruneEmptyFolders,true);
        assert.equal(fs.readFileSync(file,"utf8"),"original leftover");assert.equal(journal.hasPending(),false);
    } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error ? reject(error) : resolve()));}
});

test("cleanup yields after bounded work and resumes from its committed cursor without recounting",async()=>{
    const {runCleanupWorkUnit}=await import("../commands/cleanup-work.js");
    const {recordCleanupCandidate}=await import("./library-cleanup-plan.js");
    const {persistCommandOutcome}=await import("../commands/command-context.js");
    for(let i=0;i<30;i++) {
        const extra=path.join(root,`junk-${String(i).padStart(2,"0")}.json`);fs.writeFileSync(extra,"junk");
        await recordCleanupCandidate(inventoryId,extra,root,[extra],()=>{});
    }
    let job=await cleanupJob();
    try {await runCleanupWorkUnit(job,ctx);assert.fail("Expected bounded continuation");}
    catch(error) {assert.equal(await persistCommandOutcome(job,error),"requeued");}
    assert.equal((queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">).payload.cleanupStats?.deleted,25);
    job=queue.CommandQueueManager.claimForExecution(job.id,"cleanup-next-worker",60_000)! as CommandModelOf<"CleanupLibrary">;
    await runCleanupWorkUnit(job,ctx);
    assert.equal((queue.CommandQueueManager.get(job.id)! as CommandModelOf<"CleanupLibrary">).payload.cleanupStats?.deleted,31);
    assert.equal((database.db.prepare("SELECT COUNT(*) AS n FROM LibraryCleanupResults WHERE status='deleted'").get() as {n:number}).n,31);
});

test("pending parent pruning refuses a replaced directory after a committed removal",async()=>{
    const {runCleanupWorkUnit}=await import("../commands/cleanup-work.js");
    const {recordCleanupCandidate}=await import("./library-cleanup-plan.js");
    const directory=path.join(root,"replaced"),nested=path.join(directory,"junk.json");
    fs.mkdirSync(directory);fs.writeFileSync(nested,"junk");
    await recordCleanupCandidate(inventoryId,nested,root,[nested],()=>{});
    const witness=fs.lstatSync(directory,{bigint:true}),job=await cleanupJob(true);
    database.db.prepare(`INSERT INTO LibraryCleanupResults(inventory_command_id,file_path,cleanup_command_id,status,reason,directory_witnesses,prune_done)
        VALUES(?,?,?,'deleted','removed',?,0)`).run(inventoryId,nested,job.id,JSON.stringify([{path:directory,dev:String(witness.dev),ino:String(witness.ino)}]));
    fs.unlinkSync(nested);fs.renameSync(directory,directory+"-original");fs.mkdirSync(directory);
    await assert.rejects(runCleanupWorkUnit(job,ctx),/unresolved or changed paths/);
    assert.equal(fs.existsSync(directory),true);assert.equal(fs.existsSync(directory+"-original"),true);
    assert.match((database.db.prepare("SELECT prune_error FROM LibraryCleanupResults WHERE file_path=?").get(nested) as {prune_error:string}).prune_error,/directory changed/);
});
test("cleanup never lists or removes a file that a row spells differently",async()=>{
    const {previewLibraryCleanup}=await import("./library-cleanup-plan.js");
    const link=(filePath:string,relativePath:string,libraryRoot:string)=>{
        database.db.prepare("DELETE FROM ExtraFiles").run();
        database.db.prepare(`INSERT INTO ExtraFiles(artist_id,file_path,relative_path,library_root,extension,file_type)
            VALUES('artist',?,?,?,'json','extra')`).run(filePath,relativePath,libraryRoot);
        return previewLibraryCleanup(inventoryId).entries[0].reason;
    };
    assert.equal(previewLibraryCleanup(inventoryId).entries[0].reason,"unowned");
    assert.equal(link("/old/music/leftover.json","leftover.json","music"),"now_owned_or_reviewed");
    assert.equal(link(path.join(root,"Leftover.JSON"),"Leftover.JSON",root),"now_owned_or_reviewed");
    await assert.rejects(prepare(),/ownership changed/);
    assert.equal(link(path.join(root,"other","leftover.json"),"other/leftover.json",root),"unowned");
});
test("cleanup treats an NFD file name as the file its NFC row links",async()=>{
    const {linkedLibraryPathExists}=await import("./linked-library-path.js");
    const stored=path.join(root,"Beyoncé","Café.lrc");
    database.db.prepare(`INSERT INTO ExtraFiles(artist_id,file_path,relative_path,library_root,extension,file_type)
        VALUES('artist',?,?,?,'lrc','extra')`).run(stored.normalize("NFC"),"Beyoncé/Café.lrc".normalize("NFC"),root);
    assert.equal(linkedLibraryPathExists(stored.normalize("NFD")),true);
    assert.equal(linkedLibraryPathExists(path.join(root,"BEYONCÉ","café.lrc").normalize("NFD")),true);
    assert.equal(linkedLibraryPathExists(path.join(root,"Beyonce","Cafe.lrc")),false);
});
test("a full scan queues the stray cleanup only when the setting is on",async()=>{
    const {handleRescanFolders}=await import("../commands/handlers/library-handlers.js"),outcome=await import("../commands/command-context.js");
    const scan=async()=>{
        const id=queue.CommandQueueManager.push(queue.CommandNames.RescanFolders,{addNewArtists:false},`stray-${Math.random()}`);
        for(let unit=0;unit<20;unit++){
            const job=queue.CommandQueueManager.claimForExecution(id,"stray-test",60_000)! as CommandModelOf<"RescanFolders">;
            try {await handleRescanFolders(job as never,ctx);assert.equal(queue.CommandQueueManager.complete(job.id,job.worker_id!),true);return id;}
            catch(error){assert.equal(await outcome.persistCommandOutcome(job,error),"requeued");}
        }
        throw new Error("Scan did not settle");
    };
    const queued=()=>(database.db.prepare("SELECT payload FROM commands WHERE name='CleanupLibrary'").all() as Array<{payload:string}>)
        .map(row=>JSON.parse(row.payload).inventoryCommandId);
    assert.equal(config.readConfig().monitoring.remove_stray_files,false);
    await scan();
    assert.deepEqual(queued(),[]);
    const cfg=config.readConfig();cfg.monitoring.remove_stray_files=true;config.writeConfig(cfg);
    try {const id=await scan();assert.deepEqual(queued(),[id]);assert.equal(fs.existsSync(file),true);}
    finally {cfg.monitoring.remove_stray_files=false;config.writeConfig(cfg);}
});
test("a completed full scan retires superseded cleanup candidates while leaving active ones and per-artist scans alone",async()=>{
    const {handleRescanFolders}=await import("../commands/handlers/library-handlers.js"),outcome=await import("../commands/command-context.js");
    const {recordCleanupCandidate}=await import("./library-cleanup-plan.js");
    await recordCleanupCandidate(inventoryId,file,root,[file],()=>{});
    database.db.prepare("INSERT INTO LibraryCleanupResults(inventory_command_id,file_path,status,reason) VALUES(?,?,'refused','test')").run(inventoryId,file);

    // Per-artist scan must not retire root inventory candidates.
    const perArtistId=queue.CommandQueueManager.push(queue.CommandNames.RescanFolders,{artistIds:["nonexistent-artist"]},"per-artist-retire");
    const perArtistJob=queue.CommandQueueManager.claimForExecution(perArtistId,"retire-test",60_000)! as CommandModelOf<"RescanFolders">;
    await handleRescanFolders(perArtistJob as never,ctx);
    assert.equal(database.db.prepare("SELECT COUNT(*) FROM LibraryCleanupCandidates WHERE inventory_command_id=?").pluck().get(inventoryId),1);

    // Full scan completes and retires the older scan's candidates and cascaded results.
    const fullId=queue.CommandQueueManager.push(queue.CommandNames.RescanFolders,{addNewArtists:false},"full-retire");
    for(let unit=0;unit<20;unit++){
        const job=queue.CommandQueueManager.claimForExecution(fullId,"retire-test",60_000)! as CommandModelOf<"RescanFolders">;
        try {await handleRescanFolders(job as never,ctx);assert.equal(queue.CommandQueueManager.complete(job.id,job.worker_id!),true);break;}
        catch(error){assert.equal(await outcome.persistCommandOutcome(job,error),"requeued");}
    }
    assert.equal(database.db.prepare("SELECT COUNT(*) FROM LibraryCleanupCandidates WHERE inventory_command_id=?").pluck().get(inventoryId),0);
    assert.equal(database.db.prepare("SELECT COUNT(*) FROM LibraryCleanupResults WHERE inventory_command_id=?").pluck().get(inventoryId),0);
    assert.equal(database.db.prepare("SELECT COUNT(*) FROM LibraryCleanupCandidates WHERE inventory_command_id=?").pluck().get(fullId),1);
});
