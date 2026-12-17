/**
 * Recorded-shape Deezer API fixtures shared between unit tests and live smoke
 * shape-drift checks (no live network in unit tests).
 */

export const DEEZER_ARTIST_FIXTURE = {
  id: 1352097,
  name: "Bastille",
  link: "https://www.deezer.com/artist/1352097",
  picture_xl: "https://images.test/bastille.jpg",
  nb_fan: 2_000_000,
};

export const DEEZER_ALBUM_FIXTURE = {
  id: 658386461,
  title: "& (Ampersand)",
  link: "https://www.deezer.com/album/658386461",
  cover_xl: "https://images.test/album.jpg",
  release_date: "2024-10-25",
  nb_tracks: 2,
  duration: 420,
  record_type: "album",
  explicit_lyrics: true,
  upc: "123456789012",
  artist: DEEZER_ARTIST_FIXTURE,
  contributors: [DEEZER_ARTIST_FIXTURE],
};

export const DEEZER_TRACK_FIXTURE = {
  id: 3103033041,
  title: "Eurydice (Dan's Demo)",
  title_short: "Eurydice",
  title_version: "(Dan's Demo)",
  duration: 209,
  track_position: 1,
  disk_number: 1,
  release_date: "2024-10-25",
  explicit_lyrics: false,
  isrc: "QZ8BZ2411232",
  preview: "https://preview.test/track.mp3",
  rank: 500_000,
  gain: -8.4,
  artist: DEEZER_ARTIST_FIXTURE,
  contributors: [DEEZER_ARTIST_FIXTURE],
  album: DEEZER_ALBUM_FIXTURE,
};

export const DEEZER_GET_USER_DATA_FIXTURE = {
  error: [] as unknown[],
  results: {
    checkForm: "fixture-csrf-token",
    USER: {
      USER_ID: 123456,
      BLOG_NAME: "FixtureUser",
      OFFER_NAME: "HiFi",
      COUNTRY: "NL",
    },
  },
};
