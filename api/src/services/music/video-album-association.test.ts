import assert from "node:assert/strict";
import { test } from "node:test";
import {
  videoAlbumAssociationKindRank,
} from "./video-album-association.js";

test("album association kind ranks studio before compilation before live", () => {
  assert.equal(videoAlbumAssociationKindRank("Album", "[]"), 0);
  assert.equal(videoAlbumAssociationKindRank("Album", '["Compilation"]'), 2);
  assert.equal(videoAlbumAssociationKindRank("Album", '["Compilation","Live"]'), 3);
  assert.equal(videoAlbumAssociationKindRank("EP", null), 0);
});

