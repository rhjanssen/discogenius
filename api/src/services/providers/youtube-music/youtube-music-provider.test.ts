import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import type { DownloadProgress, DownloadRequest } from "../../download/download-backend.js";
import type { YtDlpProcess } from "./yt-dlp-backend.js";
import type { YtMusicBridge, YtMusicBridgeOperation } from "./ytmusicapi-bridge.js";

const testConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-youtube-music-test-"));
process.env.DISCOGENIUS_CONFIG_DIR = testConfigDir;

const {
  YOUTUBE_MUSIC_COOKIES_FILE,
  YOUTUBE_MUSIC_HEADERS_FILE,
  clearYouTubeMusicCredentials,
  getYouTubeMusicCredentialState,
  loadYouTubeMusicHeaders,
  normalizeYouTubeMusicCookies,
  parseYouTubeMusicLogin,
  saveYouTubeMusicLogin,
} = await import("./youtube-music-auth.js");
const { initDatabase } = await import("../../../database.js");
const { updateConfig } = await import("../../config/config.js");
const { YouTubeMusicCatalog, mapYouTubeMusicVideo } = await import("./youtube-music-catalog.js");
const { youtubeMusicQualityMapping } = await import("./youtube-music-quality.js");
const {
  YouTubeMusicProvider,
  parseYouTubeMusicUrl,
  youtubeMusicArtworkUrl,
} = await import("./youtube-music-provider.js");
const {
  YtDlpBackend,
  buildYouTubeMusicSourceUrl,
  parseYtDlpProgressLine,
  ytDlpLossyAudioFormat,
} = await import("./yt-dlp-backend.js");
const {
  PythonYtMusicBridge,
  getYtMusicBridgeScript,
  mapYtMusicBridgeFailure,
  YOUTUBE_MUSIC_AUTH_REQUIRED_MESSAGE,
} = await import("./ytmusicapi-bridge.js");

const {
  YOUTUBE_MUSIC_ALBUM_FIXTURE: albumFixture,
  YOUTUBE_MUSIC_ALBUM_ID: ALBUM_ID,
  YOUTUBE_MUSIC_ARTIST_FIXTURE: artistFixture,
  YOUTUBE_MUSIC_ARTIST_ID: ARTIST_ID,
  YOUTUBE_MUSIC_TRACK_ID: TRACK_ID,
  YOUTUBE_MUSIC_VIDEO_FIXTURE: videoFixture,
  YOUTUBE_MUSIC_VIDEO_ID: VIDEO_ID,
} = await import("./youtube-music-fixtures.js");

test("YouTube Music origin artwork requests uncapped Google and max-res video sources", async () => {
  const googleSource = "https://lh3.googleusercontent.com/music-cover=w544-h544-l90-rj";
  assert.equal(
    youtubeMusicArtworkUrl(googleSource, "origin"),
    "https://lh3.googleusercontent.com/music-cover=s0",
  );
  assert.equal(
    youtubeMusicArtworkUrl(
      "https://i.ytimg.com/vi/VgXOPeobPcI/hq720.jpg?sqp=crop",
      "origin",
    ),
    "https://i.ytimg.com/vi/VgXOPeobPcI/maxresdefault.jpg",
  );

  const provider = new YouTubeMusicProvider({
    catalog: {} as any,
  });
  assert.equal(
    await provider.getArtworkUrl({
      entityType: "album",
      imageId: googleSource,
      size: "origin",
    }),
    "https://lh3.googleusercontent.com/music-cover=s0",
  );
});

test("YouTube video title drops the artist name it starts with, and no other prefix", () => {
  const title = (value: string) => mapYouTubeMusicVideo({
    videoId: "vcwl-Q7pAtY", title: value, artists: [{ name: "Dire Straits", id: "UCA37MBUzQgLbUHoUQgl-p0g" }],
  }).title;
  assert.equal(title("Dire Straits - Skateaway"), "Skateaway");
  assert.equal(title("Dire Straits – Lions (Chorus, 14.10.1978)"), "Lions (Chorus, 14.10.1978)");
  assert.equal(title("Local Hero - Wild Theme"), "Local Hero - Wild Theme");
});

test("a video looked up by its id has the channel as its artist", () => {
  const { artist } = mapYouTubeMusicVideo({
    videoDetails: { videoId: "F90Cw4l-8NY", title: "Pompeii", author: "Bastille", channelId: "UCA3nrVC6HlfDs414V_SYlbQ" },
    microformat: { microformatDataRenderer: { videoDetails: { externalVideoId: "F90Cw4l-8NY", durationSeconds: "233" } } },
  });
  assert.equal(artist?.providerId, "UCA3nrVC6HlfDs414V_SYlbQ");
  assert.equal(artist?.name, "Bastille");
});

test("YouTube video cover is the watch-id still, not a related-video thumbnail", () => {
  const mapped = mapYouTubeMusicVideo({
    videoId: "08AUS7lfXCU",
    title: "Distorted Light Beam",
    thumbnails: [
      { url: "https://i.ytimg.com/vi/foXqHUopCJU/hq720.jpg", width: 1280, height: 720 },
      { url: "https://i.ytimg.com/vi/08AUS7lfXCU/hqdefault.jpg", width: 480, height: 360 },
    ],
  });
  assert.equal(mapped.cover, "https://i.ytimg.com/vi/08AUS7lfXCU/hq720.jpg");
});

class FixtureBridge implements YtMusicBridge {
  readonly calls: Array<{ operation: YtMusicBridgeOperation; payload: Record<string, unknown> }> = [];

  async request<T = unknown>(
    operation: YtMusicBridgeOperation,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    this.calls.push({ operation, payload });
    let result: unknown;
    switch (operation) {
      case "search":
        result = {
          artists: [artistFixture],
          albums: [albumFixture],
          tracks: [albumFixture.tracks[0]],
          videos: [videoFixture],
        };
        break;
      case "get_artist":
        result = artistFixture;
        break;
      case "get_artist_albums":
        result = [albumFixture];
        break;
      case "get_artist_videos":
        result = [videoFixture];
        break;
      case "get_album":
        // ytmusicapi's get_album response does not consistently echo the
        // requested browseId; the adapter must retain the requested stable id.
        result = {
          ...albumFixture,
          browseId: undefined,
          tracks: albumFixture.tracks.map((track) => ({
            ...track,
            counterpart: track.videoId === TRACK_ID ? { videoId: VIDEO_ID, title: "Pompeii (Official Music Video)" } : null,
          })),
        };
        break;
      case "get_track":
        result = {
          videoDetails: {
            videoId: TRACK_ID,
            title: "Pompeii",
            author: "Bastille",
            channelId: ARTIST_ID,
            lengthSeconds: "214",
            thumbnail: { thumbnails: [{ url: "https://img.test/pompeii.jpg", width: 640, height: 640 }] },
          },
          counterpart: {
            videoId: VIDEO_ID,
            title: "Pompeii (Official Music Video)",
          },
        };
        break;
      case "get_video":
        result = {
          videoDetails: {
            videoId: VIDEO_ID,
            title: "Pompeii (Official Music Video)",
            author: "Bastille",
            channelId: ARTIST_ID,
            lengthSeconds: "233",
            thumbnail: { thumbnails: videoFixture.thumbnails },
          },
          // ytmusicapi get_song shape (Music client), not WEB playerMicroformatRenderer.
          microformat: {
            microformatDataRenderer: {
              publishDate: "2013-01-21T08:00:00-08:00",
              uploadDate: "2013-01-21T08:00:00-08:00",
            },
          },
          streamingData: {
            adaptiveFormats: [
              { height: 720, mimeType: "video/mp4" },
              { height: 1080, mimeType: "video/mp4" },
            ],
          },
        };
        break;
      case "get_lyrics":
        result = {
          text: "I was left to my own devices",
          subtitles: "[00:00.00]I was left to my own devices",
          provider: "Source: LyricFind",
        };
        break;
      case "list_import_sources":
        result = {
          libraryArtists: [artistFixture],
          playlists: [{ playlistId: "PL_bastille_test", title: "Bastille favorites", count: 12 }],
          favorites: { count: 3, thumbnails: [{ url: "https://img.test/liked.jpg", width: 60, height: 60 }] },
          discoveryPlaylists: [{ playlistId: "PL_discovery_mix", title: "Your Mix 1", count: 50 }, { playlistId: "RDTMAK-mine", title: "My Supermix", personal: true }],
        };
        break;
      case "get_import_artists":
        result = [artistFixture];
        break;
      case "get_import_tracks":
        result = [{ videoId: TRACK_ID, title: "Pompeii", artists: [artistFixture], duration: "3:34" }];
        break;
    }
    return result as T;
  }
}

test("YouTube Music quality maps every available audio codec to lossy", () => {
  assert.equal(youtubeMusicQualityMapping.toNeutralAudio("opus"), "lossy");
  assert.equal(youtubeMusicQualityMapping.toNeutralAudio("AAC"), "lossy");
  assert.equal(youtubeMusicQualityMapping.toNeutralAudio("lossless"), null);
  assert.deepEqual(youtubeMusicQualityMapping.toNeutral(["opus"]), { audio: "lossy", spatial: [] });
  assert.equal(youtubeMusicQualityMapping.fromNeutralAudio("hires-lossless"), "YOUTUBE_LOSSY");
});

test("fixture-backed catalog maps search, album tracks, artists, and videos", async () => {
  const bridge = new FixtureBridge();
  const catalog = new YouTubeMusicCatalog(bridge);
  const search = await catalog.search("Bastille", { limit: 5 });

  assert.equal(search.artists[0].providerId, ARTIST_ID);
  assert.equal(search.artists[0].picture, "https://img.test/artist-750.jpg");
  assert.equal(search.albums[0].providerId, ALBUM_ID);
  assert.equal(search.albums[0].quality, "YOUTUBE_LOSSY");
  assert.equal(search.tracks[0].providerId, TRACK_ID);
  assert.equal(search.tracks[0].duration, 214);
  assert.equal(search.videos[0].providerId, VIDEO_ID);

  const callsBefore = bridge.calls.length;
  const tracks = await catalog.getAlbumTracks(ALBUM_ID);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].album.providerId, ALBUM_ID);
  assert.equal(tracks[0].trackNumber, 1);
  assert.equal(tracks[0].counterpartVideoId, VIDEO_ID, "ATV album track should resolve OMV counterpart");
  assert.equal(tracks[1].trackNumber, 2);
  assert.equal(tracks[1].duration, 241);
  assert.equal(tracks[1].counterpartVideoId ?? null, null);
  assert.deepEqual(bridge.calls.slice(callsBefore).map((call) => call.operation), ["get_album"]);

  const single = await catalog.getTrack(TRACK_ID);
  assert.equal(single.counterpartVideoId, VIDEO_ID);

  const video = await catalog.getVideo(VIDEO_ID);
  assert.equal(video.releaseDate, "2013-01-21");
  assert.equal(video.duration, 233);
  assert.equal(video.quality, "FHD");

  const lyrics = await catalog.getLyrics(TRACK_ID);
  assert.equal(lyrics?.subtitles, "[00:00.00]I was left to my own devices");
  assert.equal(lyrics?.provider, "Source: LyricFind");
});

test("authenticated import adapter exposes library, liked music, playlists, and discovery mixes", async () => {
  saveYouTubeMusicLogin(parseYouTubeMusicLogin("SAPISID=test-secret; __Secure-3PAPISID=second-secret"));
  const bridge = new FixtureBridge();
  const catalog = new YouTubeMusicCatalog(bridge);
  const sources = await catalog.listImportSources();
  assert.deepEqual(
    sources.map((source) => source.category),
    ["library-artists", "favorite-tracks", "playlist", "mix"],
  );
  assert.equal(sources[2].lists?.[0].id, "PL_bastille_test");
  assert.equal(sources[3].label, "Mixed for you");
  assert.equal(sources[1].summary?.itemCount, 3);
  assert.match(sources[1].summary?.image ?? "", /^https:\/\/img\.test\/liked/);
  assert.deepEqual(sources[3].lists?.map(({ id, personal }) => [id, personal]), [["PL_discovery_mix", false], ["RDTMAK-mine", true]]);

  const tracks = await catalog.getTracksForImportSource({ category: "playlist", listId: "PL_bastille_test" });
  assert.deepEqual(tracks.map((track) => [track.providerId, track.title, track.artist.name, track.duration]), [[TRACK_ID, "Pompeii", "Bastille", 214]]);
  assert.deepEqual(bridge.calls.at(-1)?.payload, { category: "playlist", listId: "PL_bastille_test" });

  const mixTracks = await catalog.getTracksForImportSource({ category: "mix", listId: "PL_discovery_mix" });
  assert.equal(mixTracks[0].title, "Pompeii");
  await assert.rejects(
    () => catalog.getTracksForImportSource({ category: "playlist" }),
    /playlist must be selected/i,
  );
});

test("provider manifest is honest about lossy audio and delegates the catalog contract", async () => {
  const catalog = new YouTubeMusicCatalog(new FixtureBridge());
  const provider = new YouTubeMusicProvider({ catalog });
  const results = await provider.search("Bastille");

  assert.equal(provider.id, "youtube-music");
  assert.equal(provider.name, "YouTube Music");
  assert.equal(provider.manifest.displayName, provider.name);
  assert.equal(provider.manifest.integration.catalogSource, "unofficial-api");
  assert.equal(provider.manifest.integration.downloadSource, "native-cli");
  assert.deepEqual(provider.manifest.imports.supported, ["library-artists", "playlist", "favorite-tracks", "mix"]);
  assert.equal(provider.capabilities.lossyStereo, true);
  assert.equal(provider.capabilities.losslessStereo, false);
  assert.equal(provider.capabilities.spatialAudio, false);
  assert.equal(provider.capabilities.musicVideos, true);
  assert.equal(provider.capabilities.lyrics, true);
  assert.equal(results.albums[0].title, "Bad Blood");
  assert.equal((await provider.getLyrics(TRACK_ID))?.text, "I was left to my own devices");

});

test("URL parsing preserves stable IDs across YouTube and YouTube Music hosts", () => {
  assert.deepEqual(
    parseYouTubeMusicUrl(`https://music.youtube.com/watch?v=${TRACK_ID}&list=RDAMVM${TRACK_ID}`),
    { type: "track", providerId: TRACK_ID },
  );
  assert.deepEqual(
    parseYouTubeMusicUrl(`https://www.youtube.com/watch?v=${VIDEO_ID}`),
    { type: "video", providerId: VIDEO_ID },
  );
  assert.deepEqual(
    parseYouTubeMusicUrl(`https://youtu.be/${VIDEO_ID}?si=test`),
    { type: "video", providerId: VIDEO_ID },
  );
  assert.deepEqual(
    parseYouTubeMusicUrl(`https://music.youtube.com/browse/${ALBUM_ID}`),
    { type: "album", providerId: ALBUM_ID },
  );
  assert.deepEqual(
    parseYouTubeMusicUrl(`https://music.youtube.com/channel/${ARTIST_ID}`),
    { type: "artist", providerId: ARTIST_ID },
  );
  assert.equal(parseYouTubeMusicUrl(`https://example.com/watch?v=${VIDEO_ID}`), null);
  assert.equal(parseYouTubeMusicUrl("https://youtube.com/@bastille"), null, "handles are not stable channel IDs");
});

test("a Cookie header alone is a complete login", () => {
  clearYouTubeMusicCredentials();
  saveYouTubeMusicLogin(parseYouTubeMusicLogin("Cookie: SAPISID=test-secret; __Secure-3PAPISID=second-secret"));

  assert.deepEqual(getYouTubeMusicCredentialState(), { browserHeadersConfigured: true, cookiesConfigured: true });
  const stored = loadYouTubeMusicHeaders();
  assert.equal(stored?.Cookie, "SAPISID=test-secret; __Secure-3PAPISID=second-secret");
  assert.match(stored?.Authorization ?? "", /SAPISIDHASH/u, "ytmusicapi recognises a browser login by this word");
  const cookies = fs.readFileSync(YOUTUBE_MUSIC_COOKIES_FILE, "utf8");
  assert.match(cookies, /^# Netscape HTTP Cookie File/u);
  assert.match(cookies, /\.youtube\.com\tTRUE\t\/\tTRUE\t2147483647\tSAPISID\ttest-secret/u);

  assert.throws(() => parseYouTubeMusicLogin({ headers: { Cookie: "safe\r\nInjected: bad" } }), /control character/i);
  assert.throws(
    () => parseYouTubeMusicLogin(JSON.stringify({ responseContext: {}, contents: {} })),
    /response body, not request headers/i,
  );
  assert.throws(() => parseYouTubeMusicLogin("PREF=dark; YSC=visitor"), /not from a signed-in session/i);
  assert.throws(() => parseYouTubeMusicLogin("  "), /Paste the copied request/i);
  assert.throws(
    () => parseYouTubeMusicLogin("SAPISID=test-secret; SID=session; __Secure-1PSIDTS=a; __Secure-1PSIDRTS=b"),
    /ties this login to your computer.*Firefox/iu,
    "Google ends a copy of a device-bound login",
  );
  clearYouTubeMusicCredentials();
  assert.deepEqual(getYouTubeMusicCredentialState(), { browserHeadersConfigured: false, cookiesConfigured: false });
});

test("the request headers Firefox copies are accepted", () => {
  clearYouTubeMusicCredentials();
  saveYouTubeMusicLogin(parseYouTubeMusicLogin([
    "POST /youtubei/v1/browse?prettyPrint=false HTTP/2",
    "Host: music.youtube.com",
    "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0",
    "X-Goog-AuthUser: 1",
    "Cookie: SAPISID=firefox-secret; SID=session",
  ].join("\r\n")));
  const stored = loadYouTubeMusicHeaders();
  assert.equal(stored?.Cookie, "SAPISID=firefox-secret; SID=session");
  assert.equal(stored?.["X-Goog-AuthUser"], "1");
  assert.match(stored?.["User-Agent"] ?? "", /Firefox/u);
  clearYouTubeMusicCredentials();
});

test("Copy as Node.js fetch paste is accepted and trimmed to auth headers", () => {
  clearYouTubeMusicCredentials();
  const fetchPaste = `fetch("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false", {
  "headers": {
    "accept": "*/*",
    "accept-language": "en-US,en;q=0.9",
    "authorization": "SAPISIDHASH abc123",
    "content-type": "application/json",
    "sec-ch-ua": "\\"Chromium\\";v=\\"120\\"",
    "sec-fetch-mode": "same-origin",
    "x-goog-authuser": "0",
    "x-origin": "https://music.youtube.com",
    "cookie": "SAPISID=fetch-secret; SID=session",
    "Referer": "https://music.youtube.com/"
  },
  "body": "{\\"context\\":{}}",
  "method": "POST"
});`;

  saveYouTubeMusicLogin(parseYouTubeMusicLogin(fetchPaste));

  const stored = JSON.parse(fs.readFileSync(YOUTUBE_MUSIC_HEADERS_FILE, "utf8")) as Record<string, string>;
  assert.equal(stored.Authorization, "SAPISIDHASH abc123");
  assert.equal(stored.Cookie, "SAPISID=fetch-secret; SID=session");
  assert.equal(stored["X-Goog-AuthUser"], "0");
  assert.equal(stored["x-origin"], "https://music.youtube.com");
  assert.equal(stored.Accept, "*/*");
  assert.equal(stored["Content-Type"], "application/json");
  assert.equal(stored["sec-ch-ua"], undefined);
  assert.equal(stored.Referer, undefined);
  assert.equal(getYouTubeMusicCredentialState().cookiesConfigured, true);
  clearYouTubeMusicCredentials();
});

test("a fetch paste without cookies says which copy to use", () => {
  assert.throws(() => parseYouTubeMusicLogin(`fetch("https://music.youtube.com/youtubei/v1/browse", {
  "headers": { "authorization": "SAPISIDHASH xyz", "x-goog-authuser": "1" },
  "method": "POST",
  "credentials": "include"
});`), /no cookies in it.*Copy as fetch \(Node\.js\)/iu);
});

test("Netscape cookies keep youtube.com family cookies and drop unrelated hosts", () => {
  const netscape = [
    "# Netscape HTTP Cookie File",
    ".youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tyoutube-secret",
    "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2147483647\t__Secure-3PSID\thttp-only-secret",
    "music.youtube.com\tFALSE\t/\tTRUE\t2147483647\tHOST_ONLY\thost-secret",
    "youtube.com\tFALSE\t/\tTRUE\t2147483647\tROOT_HOST_ONLY\troot-host-secret",
    "www.youtube.com\tFALSE\t/\tTRUE\t2147483647\tWWW_ONLY\twww-secret",
    ".google.com\tTRUE\t/\tTRUE\t2147483647\tGOOGLE\tgoogle-secret",
    ".example.com\tTRUE\t/\tTRUE\t2147483647\tUNRELATED\tunrelated-secret",
  ].join("\n");

  clearYouTubeMusicCredentials();
  saveYouTubeMusicLogin(parseYouTubeMusicLogin(netscape));

  assert.equal(
    loadYouTubeMusicHeaders()?.Cookie,
    "SAPISID=youtube-secret; __Secure-3PSID=http-only-secret; HOST_ONLY=host-secret; ROOT_HOST_ONLY=root-host-secret; WWW_ONLY=www-secret",
  );
  const stored = fs.readFileSync(YOUTUBE_MUSIC_COOKIES_FILE, "utf8");
  assert.match(stored, /^# Netscape HTTP Cookie File/u);
  assert.match(stored, /^#HttpOnly_\.youtube\.com\tTRUE\t\/\tTRUE\t2147483647\t__Secure-3PSID\thttp-only-secret$/mu);
  assert.match(stored, /^\.youtube\.com\tTRUE\t\/\tTRUE\t2147483647\tHOST_ONLY\thost-secret$/mu);
  for (const excluded of ["google-secret", "unrelated-secret"]) {
    assert.doesNotMatch(stored, new RegExp(excluded, "u"));
  }
  clearYouTubeMusicCredentials();
});

test("each yt-dlp download gets its own cookie file and leaves the stored one alone", async () => {
  const stored = [
    "# Netscape HTTP Cookie File",
    "music.youtube.com\tFALSE\t/\tTRUE\t2147483647\tHOST_ONLY\thost-secret",
  ].join("\n");
  const storedPath = path.join(testConfigDir, "stored-cookies.txt");
  fs.writeFileSync(storedPath, stored, "utf8");
  const used: string[] = [];
  const backend = new YtDlpBackend({
    cookiesPath: storedPath,
    spawnImpl: (_binary, args) => {
      const child = new FakeYtDlpProcess();
      const cookiesPath = args[args.indexOf("--cookies") + 1];
      used.push(cookiesPath);
      // Host-only music.youtube.com cookies must reach googlevideo too.
      assert.match(
        fs.readFileSync(cookiesPath, "utf8"),
        /^\.youtube\.com\tTRUE\t\/\tTRUE\t2147483647\tHOST_ONLY\thost-secret$/mu,
      );
      fs.writeFileSync(cookiesPath, "written back by yt-dlp");
      setImmediate(() => child.emit("close", 0));
      return child as unknown as YtDlpProcess;
    },
    mediaFileFinder: async () => [path.join(testConfigDir, `${TRACK_ID}.opus`)],
  });
  await Promise.all(["cookies-job-1", "cookies-job-2"].map((job) =>
    backend.download(baseDownloadRequest(path.join(testConfigDir, job)), { onProgress() {} })));

  assert.equal(new Set([storedPath, ...used]).size, 3);
  assert.equal(fs.readFileSync(storedPath, "utf8"), stored);
  assert.deepEqual(used.filter((cookiesPath) => fs.existsSync(path.dirname(cookiesPath))), []);
});

const ROLLING_LOGIN = "SID=session; SAPISID=key; LOGIN_INFO=account; SIDCC=old; PREF=mine";

/** Runs one download in which YouTube answers with these cookies. */
async function downloadWhile(change: (cookies: string) => string, meanwhile = () => {}): Promise<void> {
  const backend = new YtDlpBackend({
    spawnImpl: (_binary, args) => {
      const child = new FakeYtDlpProcess();
      const cookiesPath = args[args.indexOf("--cookies") + 1];
      fs.writeFileSync(cookiesPath, change(fs.readFileSync(cookiesPath, "utf8")));
      meanwhile();
      setImmediate(() => child.emit("close", 0));
      return child as unknown as YtDlpProcess;
    },
    mediaFileFinder: async () => [path.join(testConfigDir, `${TRACK_ID}.opus`)],
  });
  await backend.download(baseDownloadRequest(path.join(testConfigDir, "renewed-cookies")), { onProgress() {} });
}

test("cookies that YouTube renews during a download are used for the next request", async () => {
  saveYouTubeMusicLogin(parseYouTubeMusicLogin(ROLLING_LOGIN));
  await downloadWhile((cookies) => cookies.replace("SIDCC\told", "SIDCC\tnew").replace("PREF\tmine", "PREF\tyt-dlp"));

  assert.equal(loadYouTubeMusicHeaders()?.Cookie, "SID=session; SAPISID=key; LOGIN_INFO=account; SIDCC=new; PREF=mine");
  assert.match(fs.readFileSync(YOUTUBE_MUSIC_COOKIES_FILE, "utf8"), /\tSIDCC\tnew$/mu);
  clearYouTubeMusicCredentials();
});

test("a download never overwrites a login pasted meanwhile, nor keeps the answer of a signed-out session", async () => {
  saveYouTubeMusicLogin(parseYouTubeMusicLogin(ROLLING_LOGIN));
  await downloadWhile((cookies) => cookies.replace(/^.*LOGIN_INFO.*\n/mu, "").replace("SIDCC\told", "SIDCC\tsigned-out"));
  assert.match(loadYouTubeMusicHeaders()?.Cookie ?? "", /SIDCC=old/u);

  await downloadWhile(
    (cookies) => cookies.replace("SIDCC\told", "SIDCC\tnew"),
    () => saveYouTubeMusicLogin(parseYouTubeMusicLogin("SID=other; SAPISID=key2; LOGIN_INFO=account2; SIDCC=fresh")),
  );
  assert.equal(loadYouTubeMusicHeaders()?.Cookie, "SID=other; SAPISID=key2; LOGIN_INFO=account2; SIDCC=fresh");

  saveYouTubeMusicLogin(parseYouTubeMusicLogin(ROLLING_LOGIN));
  await downloadWhile(
    (cookies) => cookies.replace("SIDCC\told", "SIDCC\tnew"),
    () => saveYouTubeMusicLogin(parseYouTubeMusicLogin(ROLLING_LOGIN.replace("SIDCC=old", "SIDCC=pasted"))),
  );
  assert.match(loadYouTubeMusicHeaders()?.Cookie ?? "", /SIDCC=pasted/u);
  clearYouTubeMusicCredentials();
});

test("Netscape cookies reject exports without a youtube.com cookie", () => {
  const unrelated = [
    "# Netscape HTTP Cookie File",
    ".google.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tgoogle-secret",
    ".example.com\tTRUE\t/\tTRUE\t2147483647\tSESSION\tunrelated-secret",
  ].join("\n");
  assert.throws(
    () => normalizeYouTubeMusicCookies(unrelated),
    /does not contain any cookies for youtube\.com/u,
  );
});

test("diagnostics distinguish public catalog access from authenticated library access", async () => {
  const provider = new YouTubeMusicProvider({
    catalog: new YouTubeMusicCatalog(new FixtureBridge()),
    capabilityProbe: async () => ({
      pythonBinary: "/opt/ytmusic-venv/bin/python",
      pythonAvailable: true,
      bridgeScript: "/app/api/src/services/providers/youtube-music/ytmusicapi-bridge.py",
      bridgeScriptAvailable: true,
      ytmusicapiAvailable: true,
      ytDlpBinary: "yt-dlp",
      ytDlpAvailable: true,
      ffmpegAvailable: true,
      browserHeadersConfigured: false,
      cookiesConfigured: false,
    }),
  });
  const auth = await provider.getAuthStatus();
  assert.equal(auth.connected, false);
  assert.equal(auth.remoteCatalogAvailable, true);
  assert.equal(auth.canAccessLocalLibrary, false);
  assert.equal(auth.premium, false);

  const diagnostics = await provider.getDiagnostics();
  assert.deepEqual(diagnostics.map((item) => item.status), ["warning", "ok", "ok"]);
  assert.match(diagnostics[0].message, /Public catalog access/u);
});

test("Python bridge is dependency-injectable and passes a bounded JSON request", async () => {
  let captured: unknown;
  const bridge = new PythonYtMusicBridge({
    scriptPath: getYtMusicBridgeScript(),
    headersPath: path.join(testConfigDir, "missing-browser.json"),
    pythonBinary: "fixture-python",
    runner: async (request) => {
      captured = request;
      return { code: 0, stdout: JSON.stringify({ artists: [artistFixture] }), stderr: "" };
    },
  });
  const result = await bridge.request<{ artists: unknown[] }>("search", { query: "Bastille", limit: 1 });
  assert.equal(result.artists.length, 1);
  const request = captured as { binary: string; args: string[]; input: string; timeoutMs: number };
  assert.equal(request.binary, "fixture-python");
  assert.equal(request.args.at(-1), "search");
  assert.deepEqual(JSON.parse(request.input), { query: "Bastille", limit: 1 });
  assert.equal(request.timeoutMs, 45_000);
});

test("liked-songs sign-in KeyError is mapped to a reconnect message", async () => {
  const rawKeyError = [
    'KeyError: "Unable to find \'twoColumnBrowseResultsRenderer\' using path ',
    "['contents', 'twoColumnBrowseResultsRenderer', 'tabs', 0, 'tabRenderer', 'content', ",
    "'sectionListRenderer', 'contents', 0] on {'singleColumnBrowseResultsRenderer': ",
    "{'tabs': [{'tabRenderer': {'selected': True, 'content': {'sectionListRenderer': ",
    "{'contents': [{'itemSectionRenderer': {'contents': [{'messageRenderer': ",
    "{'text': {'runs': [{'text': 'Looking for what you’ve liked?'}]}, ",
    "'button': {'buttonRenderer': {'text': {'runs': [{'text': 'Sign in'}]}}}]}}]}}]}}]}\"",
  ].join("");

  assert.equal(mapYtMusicBridgeFailure(rawKeyError, ""), YOUTUBE_MUSIC_AUTH_REQUIRED_MESSAGE);
  assert.equal(
    mapYtMusicBridgeFailure("RuntimeError: YouTube Music authentication is missing or expired. Sign in at music.youtube.com", ""),
    YOUTUBE_MUSIC_AUTH_REQUIRED_MESSAGE,
  );
  assert.match(mapYtMusicBridgeFailure("ValueError: unsupported import category: nope", ""), /unsupported import category/i);

  const bridge = new PythonYtMusicBridge({
    scriptPath: getYtMusicBridgeScript(),
    headersPath: path.join(testConfigDir, "missing-browser.json"),
    pythonBinary: "fixture-python",
    runner: async () => ({ code: 1, stdout: "", stderr: rawKeyError }),
  });
  await assert.rejects(
    () => bridge.request("get_import_tracks", { category: "favorite-tracks" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /ytmusicapi bridge failed/);
      assert.match(error.message, /authentication is missing or expired/i);
      assert.doesNotMatch(error.message, /twoColumnBrowseResultsRenderer/i);
      return true;
    },
  );
});

test("liked music import fails clearly when browser headers are missing", async () => {
  clearYouTubeMusicCredentials();
  const catalog = new YouTubeMusicCatalog(new FixtureBridge());
  await assert.rejects(
    () => catalog.getTracksForImportSource({ category: "favorite-tracks" }),
    /authentication is missing or expired/i,
  );
});

test("stub User-Agent is upgraded when saving YouTube Music credentials", () => {
  clearYouTubeMusicCredentials();
  saveYouTubeMusicLogin(parseYouTubeMusicLogin({
    headers: {
      Authorization: "SAPISIDHASH test-hash",
      Cookie: "SAPISID=test-secret; __Secure-3PAPISID=second-secret",
      "User-Agent": "Mozilla/5.0",
    },
  }));
  const stored = loadYouTubeMusicHeaders();
  assert.ok(stored?.["User-Agent"]);
  assert.notEqual(stored?.["User-Agent"], "Mozilla/5.0");
  assert.match(stored?.["User-Agent"] || "", /Firefox|Chrome|Safari/i);
  clearYouTubeMusicCredentials();
});

test("yt-dlp arguments use provider-ID filenames and select audio/video formats explicitly", () => {
  const backend = new YtDlpBackend();
  const audioRequest: DownloadRequest = {
    provider: "youtube-music",
    entityType: "track",
    providerId: TRACK_ID,
    downloadPath: path.join(testConfigDir, "audio-job"),
  };
  const audioArgs = backend.buildArgs(audioRequest);
  assert.equal(audioArgs[audioArgs.indexOf("--js-runtimes") + 1], "node");
  assert.equal(audioArgs[audioArgs.indexOf("--preset-alias") + 1], "sleep");
  assert.ok(audioArgs.includes("--extract-audio"));
  // `best` means "do not re-encode". YouTube serves AAC *or* Opus and the tier
  // does not decide which, so forcing Opus decoded AAC and re-encoded it — a
  // second lossy generation that could only lose signal.
  assert.equal(audioArgs[audioArgs.indexOf("--audio-format") + 1], "best");
  assert.equal(audioArgs[audioArgs.indexOf("--format") + 1], "bestaudio[audio_channels<=?2]/best[audio_channels<=?2]");
  assert.ok(!audioArgs.includes("--audio-quality"), "no re-encode quality to set");
  assert.ok(audioArgs.includes("--force-ipv4"));
  assert.equal(
    audioArgs[audioArgs.indexOf("--extractor-args") + 1],
    "youtube:player_client=web_embedded,android",
  );
  const signedInArgs = backend.buildArgs(audioRequest, "/tmp/cookies.txt").join(" ");
  assert.doesNotMatch(signedInArgs, /player_client/, "yt-dlp picks the best audio for a signed-in account");
  assert.ok(audioArgs.includes("--no-playlist"));
  assert.equal(audioArgs.at(-1), `https://www.youtube.com/watch?v=${TRACK_ID}`);
  assert.ok(audioArgs.some((arg) => arg.endsWith("%(id)s.%(ext)s")));

  const videoArgs = backend.buildArgs({ ...audioRequest, entityType: "video", providerId: VIDEO_ID });
  const videoFormat = videoArgs[videoArgs.indexOf("--format") + 1];
  assert.match(String(videoFormat), /bestvideo\*\[height<=\d+\]\+bestaudio\/best\[height<=\d+\]\/best/);
  assert.ok(videoArgs.includes("--merge-output-format"));
  assert.equal(videoArgs.at(-1), `https://www.youtube.com/watch?v=${VIDEO_ID}`);

  const albumArgs = backend.buildArgs({ ...audioRequest, entityType: "album", providerId: ALBUM_ID });
  assert.ok(albumArgs.includes("--yes-playlist"));
  assert.equal(albumArgs.at(-1), `https://music.youtube.com/browse/${ALBUM_ID}`);
  assert.throws(() => buildYouTubeMusicSourceUrl("track", "not-an-id"), /Invalid YouTube video ID/u);
  assert.throws(
    () => buildYouTubeMusicSourceUrl("video", `https://example.com/watch?v=${VIDEO_ID}`),
    /Only youtube\.com/u,
  );
});

test("a video comes in the preferred codec, after its resolution", () => {
  initDatabase();
  const formatSort = () => {
    const args = new YtDlpBackend().buildArgs({
      provider: "youtube-music", entityType: "video", providerId: VIDEO_ID, downloadPath: path.join(testConfigDir, "video-job"),
    });
    return args[args.indexOf("--format-sort") + 1];
  };
  assert.equal(formatSort(), "res,fps,vcodec:h264,acodec:aac");
  updateConfig("quality", { video_codec: "av1" });
  assert.equal(formatSort(), "res,fps,vcodec:av1");
  updateConfig("quality", { video_codec: "h264" });
});

test("yt-dlp Low format selector caps bitrate instead of taking Premium bestaudio", () => {
  assert.equal(ytDlpLossyAudioFormat("low"), "bestaudio[abr<=160][audio_channels<=?2]/bestaudio[tbr<=160][audio_channels<=?2]/bestaudio[audio_channels<=?2]");
  assert.equal(ytDlpLossyAudioFormat("normal"), "bestaudio[audio_channels<=?2]/best[audio_channels<=?2]");
  assert.equal(ytDlpLossyAudioFormat("high"), "bestaudio[audio_channels<=?2]/best[audio_channels<=?2]");
  assert.equal(ytDlpLossyAudioFormat("max"), "bestaudio[audio_channels<=?2]/best[audio_channels<=?2]");
});

test("yt-dlp album acquisition downloads exact selected tracks instead of a redirected album playlist", () => {
  const backend = new YtDlpBackend();
  const request: DownloadRequest = {
    provider: "youtube-music", entityType: "album", providerId: ALBUM_ID,
    downloadPath: path.join(testConfigDir, "selected-album"),
    trackIds: [TRACK_ID, VIDEO_ID, TRACK_ID],
  };
  const args = backend.buildArgs(request);
  assert.deepEqual(args.filter(arg => arg.startsWith("https://")), [
    `https://www.youtube.com/watch?v=${TRACK_ID}`,
    `https://www.youtube.com/watch?v=${VIDEO_ID}`,
  ]);
  assert.ok(args.includes("--no-playlist"));
  assert.ok(!args.includes("--yes-playlist"));
  assert.throws(() => backend.buildArgs({ ...request, trackIds: ["invalid"] }), /invalid selected track ID/);
});

test("yt-dlp progress parser keeps provider identity and playlist-wide progress", () => {
  const event = parseYtDlpProgressLine(
    `DG_PROGRESS\t50.0%\t2\t4\t${TRACK_ID}\tPompeii\t1.2MiB/s\t00:05`,
  );
  assert.ok(event);
  assert.equal(event.progress, 38);
  assert.equal(event.currentFileNum, 2);
  assert.equal(event.totalFiles, 4);
  assert.equal(event.currentProviderTrackId, TRACK_ID);
  assert.equal(event.trackProgress, 50);
  assert.equal(event.speed, "1.2MiB/s");

  const completed = parseYtDlpProgressLine(`DG_DONE\t4\t4\t${TRACK_ID}\tPompeii\t/tmp/${TRACK_ID}.opus`);
  assert.equal(completed?.progress, 100);
  assert.equal(completed?.trackStatus, "completed");
});

class FakeYtDlpProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("close", null));
    return true;
  }
}

function baseDownloadRequest(downloadPath: string): DownloadRequest {
  return {
    provider: "youtube-music",
    entityType: "track",
    providerId: TRACK_ID,
    downloadPath,
  };
}

test("yt-dlp backend reports progress and rejects a zero-file success", async () => {
  const successProgress: DownloadProgress[] = [];
  const successBackend = new YtDlpBackend({
    binary: "fixture-yt-dlp",
    cookiesPath: path.join(testConfigDir, "missing-cookies.txt"),
    spawnImpl: () => {
      const child = new FakeYtDlpProcess();
      queueMicrotask(() => {
        child.stdout.write(`DG_PROGRESS\t42.0%\t1\t1\t${TRACK_ID}\tPompeii\t2MiB/s\t00:03\n`);
        child.stdout.write(`DG_DONE\t1\t1\t${TRACK_ID}\tPompeii\t/tmp/${TRACK_ID}.opus\n`);
        child.emit("close", 0);
      });
      return child as unknown as YtDlpProcess;
    },
    mediaFileFinder: async () => [path.join(testConfigDir, `${TRACK_ID}.opus`)],
  });
  await successBackend.download(baseDownloadRequest(path.join(testConfigDir, "success-job")), {
    onProgress: (progress) => successProgress.push(progress),
  });
  assert.ok(successProgress.some((progress) => progress.currentProviderTrackId === TRACK_ID));
  assert.equal(successProgress.at(-1)?.progress, 100);

  const emptyBackend = new YtDlpBackend({
    spawnImpl: () => {
      const child = new FakeYtDlpProcess();
      queueMicrotask(() => child.emit("close", 0));
      return child as unknown as YtDlpProcess;
    },
    mediaFileFinder: async () => [],
  });
  await assert.rejects(
    () => emptyBackend.download(baseDownloadRequest(path.join(testConfigDir, "empty-job")), { onProgress() {} }),
    /without producing provider-ID-named media files/u,
  );
});

function failingYtDlp(stderr: string): InstanceType<typeof YtDlpBackend> {
  return new YtDlpBackend({
    spawnImpl: () => {
      const child = new FakeYtDlpProcess();
      queueMicrotask(() => {
        child.stderr.write(stderr);
        child.emit("close", 1);
      });
      return child as unknown as YtDlpProcess;
    },
    mediaFileFinder: async () => [],
  });
}

test("yt-dlp failures keep their reason and name a removed video", async () => {
  const { ProviderUnavailableError } = await import("../../download/provider-unavailable-error.js");
  const request = { ...baseDownloadRequest(path.join(testConfigDir, "failed-job")), entityType: "album" as const, providerId: "MPREb_uCKniDZrvjZ" };

  const bare = await failingYtDlp("WARNING: [youtube] Rd3qeJfZmVE: Requested format is not available\nERROR:\n")
    .download(request, { onProgress() {} }).then(() => null, (error: unknown) => error);
  assert.ok(bare instanceof Error);
  assert.match(bare.message, /Requested format is not available/u);

  const removed = await failingYtDlp("ERROR: [youtube] KLW0TLSmdr4: This video is not available\n")
    .download(request, { onProgress() {} }).then(() => null, (error: unknown) => error);
  assert.ok(removed instanceof ProviderUnavailableError, String(removed));
  assert.equal(removed.provider, "youtube-music");
  assert.equal(removed.entityType, "track");
  assert.equal(removed.providerId, "KLW0TLSmdr4");

  const throttled = await failingYtDlp("ERROR: [youtube] KLW0TLSmdr4: Video unavailable. This content isn't available, try again later.\n")
    .download(request, { onProgress() {} }).then(() => null, (error: unknown) => error);
  assert.equal(throttled instanceof ProviderUnavailableError, false);
});

test("a YouTube bot check holds the provider until new cookies or a few hours have passed", async () => {
  const { ProviderAuthError } = await import("../provider-auth-error.js");
  const { providerNeedsReauth, recordProviderAuthFailure } = await import("../provider-auth-state.js");
  const { releaseYouTubeBotCheckHold, YOUTUBE_BOT_CHECK_RETRY_MS } = await import("./youtube-bot-check.js");
  const { initDatabase } = await import("../../../database.js");
  initDatabase();

  for (const apostrophe of ["'", "\u2019"]) {
    const refused = await failingYtDlp(`ERROR: [youtube] KLW0TLSmdr4: Sign in to confirm you${apostrophe}re not a bot. Use --cookies-from-browser or --cookies\n`)
      .download(baseDownloadRequest(path.join(testConfigDir, "bot-job")), { onProgress() {} }).then(() => null, (error: unknown) => error);
    assert.ok(refused instanceof ProviderAuthError, String(refused));
    assert.equal(refused.provider, "youtube-music");
  }

  await recordProviderAuthFailure("youtube-music", "Sign in to confirm you're not a bot");
  assert.equal(await releaseYouTubeBotCheckHold(), false);
  assert.equal(providerNeedsReauth("youtube-music"), true);

  const realNow = Date.now;
  Date.now = () => realNow() + YOUTUBE_BOT_CHECK_RETRY_MS + 1_000;
  try {
    assert.equal(await releaseYouTubeBotCheckHold(), true);
  } finally {
    Date.now = realNow;
  }
  assert.equal(providerNeedsReauth("youtube-music"), false);

  await recordProviderAuthFailure("youtube-music", "The YouTube cookies are no longer valid. Sign in to confirm you're not a bot");
  Date.now = () => realNow() + 2 * YOUTUBE_BOT_CHECK_RETRY_MS;
  try {
    assert.equal(await releaseYouTubeBotCheckHold(), false, "waiting does not bring back a session that YouTube ended");
  } finally {
    Date.now = realNow;
  }
  clearYouTubeMusicCredentials();
  const connect = async (page: string) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(page)) as typeof fetch;
    try {
      await new YouTubeMusicProvider().saveCredentials({ login: "SAPISID=test-secret" });
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  await assert.rejects(connect('{"LOGGED_IN":false}'), /no longer accepts these cookies/i);
  assert.equal(getYouTubeMusicCredentialState().cookiesConfigured, false, "a refused login is not saved");
  assert.equal(providerNeedsReauth("youtube-music"), true);

  await connect('{"LOGGED_IN":true}');
  assert.equal(getYouTubeMusicCredentialState().cookiesConfigured, true);
  assert.equal(providerNeedsReauth("youtube-music"), false);
});

test("a YouTube refusal says so when the saved cookies have expired", async () => {
  const { ProviderAuthError } = await import("../provider-auth-error.js");
  const { providerAuthCopy } = await import("../provider-auth-state.js");
  const { presentFailure } = await import("../../commands/failure-presentation.js");
  const refused = await failingYtDlp(
    "WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.\n"
    + "ERROR: [youtube] KLW0TLSmdr4: Sign in to confirm you're not a bot.\n",
  ).download(baseDownloadRequest(path.join(testConfigDir, "expired-job")), { onProgress() {} }).then(() => null, (error: unknown) => error);

  assert.ok(refused instanceof ProviderAuthError, String(refused));
  assert.equal(presentFailure(refused.message, { provider: "youtube-music" })?.summary, "Your YouTube cookies have expired");
  assert.equal(providerAuthCopy("youtube-music", refused.message).queueMessage, "Waiting for new YouTube cookies");
});

test("yt-dlp backend terminates the child process when a running job is cancelled", async () => {
  const controller = new AbortController();
  let child: FakeYtDlpProcess | null = null;
  const backend = new YtDlpBackend({
    spawnImpl: () => {
      child = new FakeYtDlpProcess();
      setImmediate(() => controller.abort());
      return child as unknown as YtDlpProcess;
    },
    mediaFileFinder: async () => [path.join(testConfigDir, `${TRACK_ID}.opus`)],
  });
  await assert.rejects(
    () => backend.download(baseDownloadRequest(path.join(testConfigDir, "cancel-job")), {
      signal: controller.signal,
      onProgress() {},
    }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal((child as FakeYtDlpProcess | null)?.killed, true);
});

test("yt-dlp keeps the actual failing track error when later downloads emit warnings", async () => {
  const backend = new YtDlpBackend({
    spawnImpl: () => {
      const child = new FakeYtDlpProcess();
      queueMicrotask(() => {
        child.stderr.write("ERROR: [youtube] failed-track: Video unavailable\n");
        for (let i = 0; i < 20; i++) child.stderr.write(`WARNING: later-track-${i}: fallback client used\n`);
        child.emit("close", 1);
      });
      return child as unknown as YtDlpProcess;
    },
  });
  await assert.rejects(
    backend.download(baseDownloadRequest(path.join(testConfigDir, "failed-album")), { onProgress() {} }),
    /ERROR: \[youtube\] failed-track: Video unavailable/,
  );
});

test("YouTube Music passes on whether a track is explicit", async () => {
  const { mapYouTubeMusicTrack } = await import("./youtube-music-catalog.js");
  assert.equal(mapYouTubeMusicTrack({ videoId: "vid1", title: "T", isExplicit: true }).explicit, true);
  assert.equal(mapYouTubeMusicTrack({ videoId: "vid1", title: "T", isExplicit: false }).explicit, false);
  assert.equal(mapYouTubeMusicTrack({ videoId: "vid1", title: "T" }).explicit, null);
});

test("YouTube catalog labels offers NORMAL-tier Premium once the session is Premium", async () => {
  const { mapYouTubeMusicAlbum, mapYouTubeMusicTrack } = await import("./youtube-music-catalog.js");
  const { youtubeMusicQualityMapping } = await import("./youtube-music-quality.js");
  const { publishProviderSessionCapabilities, clearProviderSessionCapabilities } = await import("../provider-session-capabilities.js");
  try {
    publishProviderSessionCapabilities("youtube-music", { youtubePremium: false });
    assert.equal(mapYouTubeMusicAlbum({ browseId: "MPREb_free", title: "Free" }).quality, "YOUTUBE_LOSSY");
    publishProviderSessionCapabilities("youtube-music", { youtubePremium: true });
    assert.equal(mapYouTubeMusicAlbum({ browseId: "MPREb_prem", title: "Premium" }).quality, "YOUTUBE_PREMIUM");
    assert.equal(mapYouTubeMusicTrack({ videoId: "vid1", title: "T" }).quality, "YOUTUBE_PREMIUM");
    assert.equal(youtubeMusicQualityMapping.toNeutralAudio("YOUTUBE_PREMIUM"), "lossy");
  } finally {
    clearProviderSessionCapabilities("youtube-music");
  }
});
