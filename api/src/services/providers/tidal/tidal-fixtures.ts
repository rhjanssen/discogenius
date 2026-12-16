/**
 * Recorded-shape TIDAL API fixtures shared between unit tests and live smoke
 * shape-drift checks (no live network in unit tests).
 */

export const TIDAL_SESSION_RESPONSE_FIXTURE = {
  sessionId: "00000000-0000-0000-0000-000000000000",
  userId: 123456,
  countryCode: "NL",
};

export const TIDAL_V1_ALBUM_RESPONSE_FIXTURE = {
  id: 19249031,
  title: "Bad Blood",
  duration: 2630,
  numberOfTracks: 12,
  numberOfVideos: 0,
  numberOfVolumes: 1,
  releaseDate: "2013-03-04",
  upc: "00602537312733",
  audioQuality: "LOSSLESS",
  explicit: false,
  artist: {
    id: 4781900,
    name: "Bastille",
  },
  mediaMetadata: {
    tags: ["LOSSLESS"],
  },
};

export const TIDAL_OPENAPI_ALBUMS_RESPONSE_FIXTURE = {
  data: [
    {
      id: "19249031",
      type: "albums",
      attributes: {
        title: "Bad Blood",
        barcodeId: "00602537312733",
        numberOfItems: 12,
        duration: "PT43M50S",
        releaseDate: "2013-03-04",
        explicit: false,
        mediaTags: ["LOSSLESS"],
      },
    },
  ],
};

export const TIDAL_OPENAPI_TRACK_FIXTURE = {
  ref: { id: "track-21", type: "tracks", meta: { trackNumber: 21, volumeNumber: 1 } },
  resource: {
    id: "track-21",
    type: "tracks",
    attributes: {
      title: "Track 21",
      duration: "PT3M5S",
      copyright: { text: "(P) Example Records" },
      isrc: "DEE861400339",
      mediaTags: ["LOSSLESS"],
    },
    relationships: {
      artists: { data: [{ id: "4781900", type: "artists" }] },
    },
  },
  includedArtist: {
    id: "4781900",
    type: "artists",
    attributes: { name: "Bakermat" },
  },
};
