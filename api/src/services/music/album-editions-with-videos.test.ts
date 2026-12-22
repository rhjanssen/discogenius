import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";
import { seedArtistWithTidalEditions } from "../../test-support/tidal-editions-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("album-editions-with-videos");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));
const { LibraryReleaseSelectionService } = await import("./library-release-selection-service.js");

test("an album shows its editions while the video library is on", () => {
  seedArtistWithTidalEditions(db, "bastille", [101]);
  assert.ok(db.prepare("SELECT 1 FROM Libraries WHERE name = 'Video' AND enabled = 1").get());

  const { libraries } = new LibraryReleaseSelectionService(db).getAvailability("group-1");
  assert.ok(libraries.length > 0);
  assert.ok(!libraries.some((library) => library.name === "Video"));
  const stereo = libraries.find((library) => library.allowedSourceFormats.includes("lossless"));
  assert.equal(stereo?.selections[0].plans[0].provider, "tidal");
});
