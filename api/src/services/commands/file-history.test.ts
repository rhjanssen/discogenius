import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("file-history");
const { db, dbModule } = await openActiveSchemaDb();
const { HISTORY_EVENT_TYPES, listFileHistory, recordHistoryEvent } = await import("./history-events.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

before(() => {
  const record = (hour: number, input: Parameters<typeof recordHistoryEvent>[0]) => {
    db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run(`2026-12-01 0${hour}:00:00`, recordHistoryEvent(input));
  };
  record(1, { eventType: HISTORY_EVENT_TYPES.TrackFileImported, sourceTitle: "Pompeii", quality: "LOSSLESS", data: { importedPath: "/music/a.flac" } });
  record(2, { eventType: HISTORY_EVENT_TYPES.TrackFileRenamed, data: { fromPath: "/music/a.flac", toPath: "/music/b.flac" } });
  record(3, { eventType: HISTORY_EVENT_TYPES.TrackFileDeleted, data: { deletedPath: "/music/b.flac", replacementPath: "/music/c.flac" } });
  record(4, { eventType: HISTORY_EVENT_TYPES.TrackFileDeleted, data: { deletedPath: "/music/d.flac", missing: true } });
  record(5, { eventType: HISTORY_EVENT_TYPES.DownloadImported, sourceTitle: "Bad Blood" });
});

test("tells what happened to each file, newest first, and leaves downloads out", () => {
  const { items, hasMore } = listFileHistory({ events: [], limit: 10, offset: 0 });
  assert.equal(hasMore, false);
  assert.deepEqual(
    items.map(({ event, path, previousPath, replacementPath, wasMissing }) => ({ event, path, previousPath, replacementPath, wasMissing })),
    [
      { event: "deleted", path: "/music/d.flac", previousPath: null, replacementPath: null, wasMissing: true },
      { event: "deleted", path: "/music/b.flac", previousPath: null, replacementPath: "/music/c.flac", wasMissing: false },
      { event: "renamed", path: "/music/b.flac", previousPath: "/music/a.flac", replacementPath: null, wasMissing: false },
      { event: "imported", path: "/music/a.flac", previousPath: null, replacementPath: null, wasMissing: false },
    ],
  );
  assert.equal(items[3].title, "Pompeii");
  assert.equal(items[3].date, "2026-12-01T01:00:00Z");
});

test("filters by event and pages", () => {
  const first = listFileHistory({ events: ["deleted"], limit: 1, offset: 0 });
  const second = listFileHistory({ events: ["deleted"], limit: 1, offset: 1 });
  assert.deepEqual([first.items[0].path, first.hasMore], ["/music/d.flac", true]);
  assert.deepEqual([second.items[0].path, second.hasMore], ["/music/b.flac", false]);
});
