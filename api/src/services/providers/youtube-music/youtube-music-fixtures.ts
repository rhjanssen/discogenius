/**
 * Recorded-shape YouTube Music (ytmusicapi bridge) fixtures shared between unit
 * tests and live smoke shape-drift checks (no live network in unit tests).
 */

export const YOUTUBE_MUSIC_ARTIST_ID = "UCbastille00000000000001";
export const YOUTUBE_MUSIC_ALBUM_ID = "MPREb_badblood_test";
export const YOUTUBE_MUSIC_TRACK_ID = "F90Cw4l-8NY";
export const YOUTUBE_MUSIC_SECOND_TRACK_ID = "4JjXAZlaelA";
export const YOUTUBE_MUSIC_VIDEO_ID = "VgXOPeobPcI";

export const YOUTUBE_MUSIC_ARTIST_FIXTURE = {
  channelId: YOUTUBE_MUSIC_ARTIST_ID,
  name: "Bastille",
  thumbnails: [
    { url: "https://img.test/artist-120.jpg", width: 120, height: 120 },
    { url: "https://img.test/artist-750.jpg", width: 750, height: 750 },
  ],
};

export const YOUTUBE_MUSIC_ALBUM_FIXTURE = {
  browseId: YOUTUBE_MUSIC_ALBUM_ID,
  title: "Bad Blood",
  type: "Album",
  year: "2013",
  trackCount: 2,
  artists: [{ id: YOUTUBE_MUSIC_ARTIST_ID, name: "Bastille" }],
  thumbnails: [{ url: "https://img.test/bad-blood.jpg", width: 544, height: 544 }],
  tracks: [
    {
      videoId: YOUTUBE_MUSIC_TRACK_ID,
      title: "Pompeii",
      duration: "3:34",
      artists: [{ id: YOUTUBE_MUSIC_ARTIST_ID, name: "Bastille" }],
    },
    {
      videoId: YOUTUBE_MUSIC_SECOND_TRACK_ID,
      title: "Things We Lost in the Fire",
      duration_seconds: 241,
      artists: [{ id: YOUTUBE_MUSIC_ARTIST_ID, name: "Bastille" }],
    },
  ],
};

export const YOUTUBE_MUSIC_VIDEO_FIXTURE = {
  videoId: YOUTUBE_MUSIC_VIDEO_ID,
  title: "Pompeii (Official Music Video)",
  duration: "3:53",
  artists: [{ id: YOUTUBE_MUSIC_ARTIST_ID, name: "Bastille" }],
  thumbnails: [{ url: "https://img.test/pompeii-video.jpg", width: 1280, height: 720 }],
};

export const YOUTUBE_MUSIC_SEARCH_FIXTURE = {
  artists: [YOUTUBE_MUSIC_ARTIST_FIXTURE],
  albums: [YOUTUBE_MUSIC_ALBUM_FIXTURE],
  tracks: [YOUTUBE_MUSIC_ALBUM_FIXTURE.tracks[0]],
  videos: [YOUTUBE_MUSIC_VIDEO_FIXTURE],
};
