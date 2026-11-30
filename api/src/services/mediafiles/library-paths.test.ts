import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { currentRenamePath, renamePathsMatch } from "./library-paths.js";

test("rename preview compares the stored absolute path, not the relative path", () => {
  const root = path.resolve("/library/music");
  const absolute = path.join(root, "Bastille", "Wild World", "01 - Good Grief.flac");
  const relative = path.join("Bastille", "Wild World", "01 - Good Grief.flac");

  assert.equal(currentRenamePath(absolute), path.resolve(absolute));
  assert.equal(renamePathsMatch(absolute, absolute), true);
  assert.equal(renamePathsMatch(absolute, path.resolve(absolute)), true);
  assert.equal(renamePathsMatch(relative, absolute), false);
  assert.equal(renamePathsMatch(absolute, path.join(root, "Bastille", "Wild World", "01 - Good Grief (2016).flac")), false);
});
