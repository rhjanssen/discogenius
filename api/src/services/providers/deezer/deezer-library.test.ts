import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { DeezerGwFetchLike } from "./deezer-gw-api.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-deezer-import-"));
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");

const { saveDeezerCredentials } = await import("./deezer-auth.js");
const { getDeezerArtistsForImportSource, getDeezerImportSources, getDeezerTracksForImportSource } = await import("./deezer-library.js");

saveDeezerCredentials({ arl: "test-arl-cookie-value-1234567890" });

/** Mirror live Deezer gw-light envelopes, which include a truthy empty `error: []`. */
function gwOk(results: Record<string, unknown>) {
  return {
    ok: true,
    status: 200,
    async json() {
      return { error: [], results };
    },
  };
}

const fixtureFetch: DeezerGwFetchLike = async (url, init) => {
  if (url.startsWith("https://api.deezer.com/chart/")) {
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 9911, title: "Hits of today", picture_big: "https://img.test/hits.jpg", nb_tracks: 60 }] }) };
  }
  const method = new URL(url).searchParams.get("method") || "";
  const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};

  if (method === "deezer.ping") {
    return gwOk({ SESSION: "sid-test" });
  }

  if (method === "deezer.getUserData") {
    return gwOk({
      checkForm: "api-token",
      USER: {
        USER_ID: 42,
        SETTING: { global: { language: "en" } },
      },
    });
  }

  if (method === "deezer.pageProfile") {
    const tab = String(body.tab || "");
    if (tab === "artists") {
      return gwOk({
        TAB: {
          artists: {
            data: [{ ART_ID: "1352097", ART_NAME: "Bastille", ART_PICTURE: "artist-md5" }],
          },
        },
      });
    }
    return gwOk({
      TAB: {
        playlists: {
          data: [{
            PLAYLIST_ID: "9911",
            TITLE: "Bastille picks",
            NB_SONG: 12,
            PLAYLIST_PICTURE: "cover-md5",
          }],
        },
      },
    });
  }

  if (method === "song.getFavoriteIds") {
    return gwOk({ data: [{ SNG_ID: 1001 }] });
  }

  if (method === "song.getListData") {
    return gwOk({
      data: [{ SNG_ID: 1001, SNG_TITLE: "Pompeii", ART_ID: 1352097, ART_NAME: "Bastille" }],
    });
  }

  if (method === "deezer.pagePlaylist") {
    assert.equal(body.playlist_id, "9911");
    return gwOk({
      SONGS: {
        data: [{
          SNG_ID: "2002", SNG_TITLE: "Happier", VERSION: "(Stripped)", ISRC: "USUG11801651", DURATION: "214",
          ART_ID: "2059871", ART_NAME: "Marshmello", ALB_ID: "77", ALB_TITLE: "Happier", ALB_PICTURE: "alb-md5",
          ARTISTS: [{ ART_ID: "2059871", ART_NAME: "Marshmello" }, { ART_ID: "1352097", ART_NAME: "Bastille" }],
        }],
      },
    });
  }

  throw new Error(`Unexpected Deezer gw-light call: ${method}`);
};

test("Deezer import sources expose favorite artists, loved tracks, user playlists and what is popular", async () => {
  const sources = await getDeezerImportSources(fixtureFetch);
  assert.deepEqual(sources.map((source) => source.category), ["followed-artists", "favorite-tracks", "playlist", "mix"]);
  assert.equal(sources[1].summary?.itemCount, 1);
  assert.deepEqual(sources[3].lists, [{ id: "9911", title: "Hits of today", image: "https://img.test/hits.jpg", itemCount: 60 }]);
  assert.equal(sources[2].lists?.[0]?.id, "9911");
  assert.match(String(sources[2].lists?.[0]?.image || ""), /cover-md5/);
});

test("Deezer import reads favorite artists, loved tracks and the tracks of a playlist", async () => {
  const followed = await getDeezerArtistsForImportSource({ category: "followed-artists" }, fixtureFetch);
  assert.equal(followed[0].name, "Bastille");
  assert.match(String(followed[0].picture || ""), /artist-md5/);

  const loved = await getDeezerTracksForImportSource({ category: "favorite-tracks" }, fixtureFetch);
  assert.deepEqual(loved.map((track) => [track.providerId, track.title, track.artist.name]), [["1001", "Pompeii", "Bastille"]]);

  assert.equal((await getDeezerTracksForImportSource({ category: "mix", listId: "9911" }, fixtureFetch)).length, 1);
  const [track] = await getDeezerTracksForImportSource({ category: "playlist", listId: "9911" }, fixtureFetch);
  assert.deepEqual(
    [track.providerId, track.title, track.version, track.isrc, track.duration, track.album.providerId, track.album.title],
    ["2002", "Happier", "(Stripped)", "USUG11801651", 214, "77", "Happier"],
  );
  assert.deepEqual(track.artists?.map((artist) => artist.name), ["Marshmello", "Bastille"]);
});
