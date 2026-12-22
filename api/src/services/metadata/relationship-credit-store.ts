import type Database from "better-sqlite3";
import { db, runGatedChunkedWrite } from "../../database.js";
import type {
  RecordingWorkLink,
  RelationshipBundle,
  RelationshipCredit,
} from "../catalog/relationship-credit-model.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";

const BATCH = 100;

export type CreditSnapshot = {
  known: Set<string>;
  credits: RelationshipCredit[];
  works: RecordingWorkLink[];
};

/** Credits for retag. Null when this database has no relationship-credit tables yet. */
export function loadCreditSnapshot(
  db: Database.Database,
  recordingMbids: Array<string | null | undefined>,
  releaseMbids: Array<string | null | undefined>,
): CreditSnapshot | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'CatalogRelationshipCredits'").get();
  const column = db.prepare("SELECT 1 FROM pragma_table_info('Recordings') WHERE name = 'relationship_credits_at'").get();
  if (!table || !column) return null;
  const recordings = [...new Set(recordingMbids.map((id) => String(id || "").trim()).filter(Boolean))];
  const releases = [...new Set(releaseMbids.map((id) => String(id || "").trim()).filter(Boolean))];
  if (recordings.length === 0 && releases.length === 0) return { known: new Set(), credits: [], works: [] };
  const knownRows = db.prepare(`
    SELECT mbid FROM Recordings
    WHERE relationship_credits_at IS NOT NULL
      AND mbid IN ${SQL_JSON_LIST}
  `).all(jsonList(recordings)) as Array<{ mbid: string }>;
  const credits = db.prepare(`
    SELECT scope, entity_mbid, role, attribute, artist_mbid, credited_name, sort_name, credit_order, medium_position
    FROM (
      SELECT c.scope AS scope, rec.mbid AS entity_mbid, c.role, c.attribute, c.artist_mbid,
             c.credited_name, c.sort_name, c.credit_order, c.medium_position
      FROM CatalogRelationshipCredits c
      JOIN Recordings rec ON rec.id = c.recording_id
      WHERE c.scope = 'recording' AND rec.mbid IN ${SQL_JSON_LIST}
      UNION ALL
      SELECT c.scope, ed.mbid, c.role, c.attribute, c.artist_mbid,
             c.credited_name, c.sort_name, c.credit_order, c.medium_position
      FROM CatalogRelationshipCredits c
      JOIN AlbumEditions ed ON ed.id = c.edition_id
      WHERE c.scope = 'release' AND ed.mbid IN ${SQL_JSON_LIST}
      UNION ALL
      SELECT c.scope, c.work_mbid, c.role, c.attribute, c.artist_mbid,
             c.credited_name, c.sort_name, c.credit_order, c.medium_position
      FROM CatalogRelationshipCredits c
      WHERE c.scope = 'work' AND c.work_mbid IN (
        SELECT w.work_mbid FROM RecordingWorks w
        JOIN Recordings rec ON rec.id = w.recording_id
        WHERE rec.mbid IN ${SQL_JSON_LIST}
      )
    )
  `).all(jsonList(recordings), jsonList(releases), jsonList(recordings)) as Array<{
    scope: RelationshipCredit["scope"];
    entity_mbid: string;
    role: string;
    attribute: string;
    artist_mbid: string;
    credited_name: string;
    sort_name: string | null;
    credit_order: number;
    medium_position: number | null;
  }>;
  const works = db.prepare(`
    SELECT rec.mbid AS recording_mbid, w.work_mbid, w.work_title, w.link_order, w.instrumental
    FROM RecordingWorks w
    JOIN Recordings rec ON rec.id = w.recording_id
    WHERE rec.mbid IN ${SQL_JSON_LIST}
  `).all(jsonList(recordings)) as Array<{
    recording_mbid: string;
    work_mbid: string;
    work_title: string;
    link_order: number;
    instrumental: number;
  }>;
  return {
    known: new Set(knownRows.map((row) => row.mbid.trim().toLowerCase())),
    credits: credits.map((row) => ({
      scope: row.scope,
      entityMbid: row.entity_mbid.trim().toLowerCase(),
      role: row.role,
      attribute: row.attribute || "",
      artistMbid: row.artist_mbid.trim().toLowerCase(),
      creditedName: row.credited_name,
      sortName: row.sort_name,
      order: row.credit_order,
      mediumPosition: row.medium_position,
    })),
    works: works.map((row) => ({
      recordingMbid: row.recording_mbid.trim().toLowerCase(),
      workMbid: row.work_mbid.trim().toLowerCase(),
      title: row.work_title,
      order: row.link_order,
      instrumental: row.instrumental === 1,
    })),
  };
}

function groupCreditsAndWorks(bundle: Pick<RelationshipBundle, "credits" | "works">) {
  const recordingCreditsByMbid = new Map<string, RelationshipCredit[]>();
  const workCreditsByMbid = new Map<string, RelationshipCredit[]>();
  const releaseCreditsByMbid = new Map<string, RelationshipCredit[]>();
  for (const credit of bundle.credits) {
    const key = credit.entityMbid.trim().toLowerCase();
    if (credit.scope === "recording") {
      let list = recordingCreditsByMbid.get(key);
      if (!list) recordingCreditsByMbid.set(key, (list = []));
      list.push(credit);
    } else if (credit.scope === "work") {
      let list = workCreditsByMbid.get(key);
      if (!list) workCreditsByMbid.set(key, (list = []));
      list.push(credit);
    } else if (credit.scope === "release") {
      let list = releaseCreditsByMbid.get(key);
      if (!list) releaseCreditsByMbid.set(key, (list = []));
      list.push(credit);
    }
  }

  const worksByRecordingMbid = new Map<string, RecordingWorkLink[]>();
  for (const work of bundle.works) {
    const key = work.recordingMbid.trim().toLowerCase();
    let list = worksByRecordingMbid.get(key);
    if (!list) worksByRecordingMbid.set(key, (list = []));
    list.push(work);
  }

  return { recordingCreditsByMbid, workCreditsByMbid, releaseCreditsByMbid, worksByRecordingMbid };
}

function prepareRelationshipStatements(db: Database.Database) {
  const insertCredit = db.prepare(`
    INSERT INTO CatalogRelationshipCredits (
      scope, recording_id, edition_id, work_mbid, role, attribute,
      artist_mbid, credited_name, sort_name, credit_order, medium_position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const recordingId = db.prepare(`SELECT id FROM Recordings WHERE mbid = ?`);
  const editionId = db.prepare(`SELECT id FROM AlbumEditions WHERE mbid = ?`);
  const deleteRecordingCredits = db.prepare(
    `DELETE FROM CatalogRelationshipCredits WHERE scope = 'recording' AND recording_id = ?`,
  );
  const deleteRecordingWorks = db.prepare(
    `DELETE FROM RecordingWorks WHERE recording_id = ?`,
  );
  const updateRecording = db.prepare(
    `UPDATE Recordings SET relationship_credits_at = CURRENT_TIMESTAMP WHERE id = ?`,
  );
  const insertWork = db.prepare(`
    INSERT OR REPLACE INTO RecordingWorks (recording_id, work_mbid, work_title, link_order, instrumental)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteWorkCredits = db.prepare(
    `DELETE FROM CatalogRelationshipCredits WHERE scope = 'work' AND work_mbid = ?`,
  );
  const deleteReleaseCredits = db.prepare(
    `DELETE FROM CatalogRelationshipCredits WHERE scope = 'release' AND edition_id = ?`,
  );

  const writeCredit = (credit: RelationshipCredit, recording: number | null, edition: number | null): void => {
    if (!isStorable(credit)) return;
    insertCredit.run(
      credit.scope,
      recording,
      edition,
      credit.scope === "work" ? credit.entityMbid : null,
      credit.role,
      credit.attribute || "",
      credit.artistMbid,
      credit.creditedName,
      credit.sortName,
      credit.order,
      credit.mediumPosition,
    );
  };

  return {
    recordingId,
    editionId,
    deleteRecordingCredits,
    deleteRecordingWorks,
    updateRecording,
    insertWork,
    deleteWorkCredits,
    deleteReleaseCredits,
    writeCredit,
  };
}

type GroupedCredits = ReturnType<typeof groupCreditsAndWorks>;

const isStorable = (credit: RelationshipCredit) => Boolean(credit.artistMbid && credit.creditedName);
const isStorableWork = (work: RecordingWorkLink) => Boolean(work.workMbid && work.title);

function creditsKey(credits: RelationshipCredit[] = []): string {
  return JSON.stringify(credits.filter(isStorable).map((credit) => JSON.stringify([
    credit.role, credit.attribute || "", credit.artistMbid.trim().toLowerCase(), credit.creditedName,
    credit.sortName ?? null, credit.order, credit.mediumPosition ?? null,
  ])).sort());
}

function worksKey(works: RecordingWorkLink[] = []): string {
  return JSON.stringify(works.filter(isStorableWork).map((work) => JSON.stringify([
    work.workMbid.trim().toLowerCase(), work.title, work.order, Boolean(work.instrumental),
  ])).sort());
}

/**
 * Drop what is stored already. A refresh finds nearly all credits unchanged,
 * and this comparison only reads, so other writers keep running.
 */
async function changedEntities(bundle: RelationshipBundle, incoming: GroupedCredits) {
  const normalized = (mbids: Iterable<string>) => [...new Set([...mbids].map((mbid) => mbid.trim().toLowerCase()).filter(Boolean))];
  const recordings: string[] = [];
  const releases: string[] = [];
  const works = new Set(normalized(bundle.works.map((work) => work.workMbid)));
  const compare = async (mbids: string[], check: (slice: string[]) => void) => {
    for (let start = 0; start < mbids.length; start += BATCH) {
      check(mbids.slice(start, start + BATCH));
      await yieldToEventLoop();
    }
  };
  await compare(normalized(bundle.queriedRecordingMbids), (slice) => {
    const snapshot = loadCreditSnapshot(db, slice, []);
    const stored = snapshot && groupCreditsAndWorks(snapshot);
    for (const mbid of slice) {
      if (!stored || !snapshot.known.has(mbid)
        || creditsKey(stored.recordingCreditsByMbid.get(mbid)) !== creditsKey(incoming.recordingCreditsByMbid.get(mbid))
        || worksKey(stored.worksByRecordingMbid.get(mbid)) !== worksKey(incoming.worksByRecordingMbid.get(mbid))) recordings.push(mbid);
      for (const work of stored?.worksByRecordingMbid.get(mbid) ?? []) {
        if (creditsKey(stored!.workCreditsByMbid.get(work.workMbid)) === creditsKey(incoming.workCreditsByMbid.get(work.workMbid))) {
          works.delete(work.workMbid);
        }
      }
    }
  });
  await compare(normalized(bundle.queriedReleaseMbids), (slice) => {
    const snapshot = loadCreditSnapshot(db, [], slice);
    const stored = snapshot && groupCreditsAndWorks(snapshot);
    for (const mbid of slice) {
      if (creditsKey(stored?.releaseCreditsByMbid.get(mbid)) !== creditsKey(incoming.releaseCreditsByMbid.get(mbid))) releases.push(mbid);
    }
  });
  return { recordings, releases, works: [...works] };
}

/**
 * Replace the stored relationship credits with what the provider sent, in
 * short write chunks.
 *
 * A null bundle means the provider did not supply relationships (WS): keep
 * the stored rows. An empty credit list for a queried MBID clears them.
 * Does not insert ArtistMetadata rows.
 */
export async function applyRelationshipRefreshAsync(bundle: RelationshipBundle | null): Promise<void> {
  if (!bundle) return;
  const statements = prepareRelationshipStatements(db);
  const incoming = groupCreditsAndWorks(bundle);
  const { recordingCreditsByMbid, workCreditsByMbid, releaseCreditsByMbid, worksByRecordingMbid } = incoming;
  const changed = await changedEntities(bundle, incoming);
  const present = (mbids: string[], select: Database.Statement) => mbids.flatMap((mbid) => {
    const row = select.get(mbid) as { id: number } | undefined;
    return row ? [{ mbid, id: row.id }] : [];
  });

  await runGatedChunkedWrite(present(changed.recordings, statements.recordingId), ({ mbid, id }) => {
    statements.deleteRecordingCredits.run(id);
    statements.deleteRecordingWorks.run(id);
    statements.updateRecording.run(id);
    for (const credit of recordingCreditsByMbid.get(mbid) ?? []) statements.writeCredit(credit, id, null);
    for (const work of worksByRecordingMbid.get(mbid) ?? []) {
      if (!isStorableWork(work)) continue;
      statements.insertWork.run(id, work.workMbid, work.title, work.order, work.instrumental ? 1 : 0);
    }
  }, BATCH, "servarr:relationship-credits");

  await runGatedChunkedWrite(changed.works, (workMbid) => {
    statements.deleteWorkCredits.run(workMbid);
    for (const credit of workCreditsByMbid.get(workMbid) ?? []) statements.writeCredit(credit, null, null);
  }, BATCH, "servarr:relationship-credits");

  await runGatedChunkedWrite(present(changed.releases, statements.editionId), ({ mbid, id }) => {
    statements.deleteReleaseCredits.run(id);
    for (const credit of releaseCreditsByMbid.get(mbid) ?? []) statements.writeCredit(credit, null, id);
  }, BATCH, "servarr:relationship-credits");
}
