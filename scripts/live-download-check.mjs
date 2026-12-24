// Drives a running Discogenius through its HTTP API with real provider credentials: looks up
// one album, downloads one track (and optionally one short release), and prints what arrived.
// Prints only named facts, because the workflow log is public.

const [base, provider, mode = "track"] = process.argv.slice(2);
const API = `${base}/api/v1`;
const ALBUM = "bf37b1a0-d94f-4230-b2c7-09b17f9f8a68"; // Bastille – Bad Blood
const TRACK_TITLE = "Pompeii";
const SHORT_RELEASE = "cd48f6d0-f9d6-4c42-bae8-52445662c8e7"; // Bastille – “&” (Ampersand), Part Two: every service has it

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { "content-type": "application/json" },
    body: options.body && JSON.stringify(options.body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${options.method || "GET"} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const describeFile = (file) => ({
  library: file.library_id ?? file.libraryId,
  path: file.relative_path ?? file.relativePath,
  type: file.file_type ?? file.fileType,
  quality: file.quality,
  codec: file.codec,
  bitDepth: file.bit_depth ?? file.bitDepth,
  sampleRate: file.sample_rate ?? file.sampleRate,
  bitrate: file.bitrate,
  duration: file.duration,
});

async function waitForFiles(listTracks, minutes) {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const files = await Promise.all((await listTracks()).map(async (track) =>
      (await request(`/track/${track.id}/files`)).items));
    const history = (await request("/queue/history?limit=20")).items;
    if (
      (files.every((items) => items.length > 0) && history.length > 0)
      || history.some((item) => item.status === "failed")
      || Date.now() > deadline
    ) return { files, history };
    await sleep(5_000);
  }
}

const { providers } = await request("/provider");
const connected = providers.find((entry) => entry.id === provider);
console.log(`${provider}: authenticated=${connected?.authenticated} catalogue=${connected?.remoteCatalogAvailable}`);
await request("/provider/priority", { method: "PUT", body: { order: [provider] } });

const albumId = mode === "album" ? SHORT_RELEASE : ALBUM;
await request(`/album/${albumId}/page`);
// Once an edition is chosen the album lists the tracks of that edition only.
const albumTracks = () => request(`/album/${albumId}/tracks`);
const allTracks = await albumTracks();
const [track] = allTracks.filter(({ title }) => title === TRACK_TITLE);
console.log(`${provider}: catalogue lists ${allTracks.length} tracks, asking for ${mode === "album" ? "the album" : track.title}`);

const startedAt = Date.now();
if (mode === "album") {
  await request(`/album/${albumId}/monitor`, { method: "POST", body: { monitored: true, allLibraries: true } });
} else {
  const queued = await request("/queue", {
    method: "POST",
    body: {
      type: "track",
      releaseGroupMbid: albumId,
      canonicalTrackMbid: track.musicbrainz_track_id,
      canonicalRecordingMbid: track.musicbrainz_recording_id,
      title: track.title,
      artist: track.artist_name,
      albumTitle: track.album_title,
    },
  });
  console.log(`${provider}: ${queued.message}`);
}

const { files, history } = await waitForFiles(mode === "album" ? albumTracks : () => [track], 8);
for (const item of history) {
  console.log(`${provider}: job ${item.type} ${item.provider}:${item.providerId} ${item.status} ${String(item.error || "").slice(0, 500)}`);
}
for (const file of files.flat()) console.log(`${provider}: file ${JSON.stringify(describeFile(file))}`);
const arrived = files.filter((items) => items.length > 0).length;
console.log(`${provider}: ${arrived} of ${files.length} tracks in the library after ${Math.round((Date.now() - startedAt) / 1000)} s`);
const others = history.filter((item) => item.provider !== provider);
if (others.length > 0) console.log(`${provider}: FAILED, the download came from ${others[0].provider}`);
process.exitCode = arrived === files.length && others.length === 0 ? 0 : 1;
