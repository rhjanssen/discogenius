import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { ensurePlannerStatistics } from "./planner-statistics.js";

const { tempDir } = prepareActiveSchemaEnv("planner-statistics");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

const statistics = () => db.prepare("SELECT tbl, idx, stat FROM sqlite_stat1 ORDER BY tbl, idx").all();

test("a start replaces statistics an older version collected", () => {
  const fixed = statistics();
  db.exec("INSERT INTO config (key, value) VALUES ('planner-test', '1') ON CONFLICT DO NOTHING; ANALYZE");
  assert.notDeepEqual(statistics(), fixed);

  ensurePlannerStatistics(db);
  assert.deepEqual(statistics(), fixed);
});
