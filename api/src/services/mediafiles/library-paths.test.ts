import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Config } from "../config/config.js";
import { currentRenamePath, libraryRootKeyForFile, renamePathsMatch } from "./library-paths.js";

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

test("in a folder shared by all libraries the file itself says which library it is in", (t) => {
  const root = path.resolve("/library/music");
  t.mock.method(Config, "getMusicPath", () => root);
  t.mock.method(Config, "getSpatialPath", () => root);
  t.mock.method(Config, "getVideoPath", () => root);

  assert.equal(libraryRootKeyForFile(root, path.join(root, "01 - Good Grief.flac")), "music");
  assert.equal(libraryRootKeyForFile(root, path.join(root, "01 - Good Grief.m4a")), "music");
  assert.equal(libraryRootKeyForFile(root, path.join(root, "01 - Good Grief [Dolby Atmos].m4a")), "spatial");
  assert.equal(libraryRootKeyForFile(root, path.join(root, "01 - Good Grief.m4a"), "DOLBY_ATMOS"), "spatial");
  assert.equal(libraryRootKeyForFile(root, path.join(root, "01 - Good Grief-video.mp4")), "videos");
});
