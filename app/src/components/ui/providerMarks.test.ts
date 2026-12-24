import { describe, expect, it } from "vitest";
import { providerAlbumUrl, providerMarkFor, providerTrackUrl, providerVideoUrl } from "./providerMarks";

describe("provider marks", () => {
  it("resolves the manifest ids used by Apple Music and YouTube Music", () => {
    expect(providerMarkFor("apple-music")?.src).toBe("/assets/images/apple_music_icon.svg");
    expect(providerMarkFor("youtube-music")?.src).toBe("/assets/images/youtube_icon.svg");
  });

  it("builds public links for every provider with stable album or video URLs", () => {
    expect(providerAlbumUrl("youtube-music", "MPREb_test")).toBe("https://music.youtube.com/browse/MPREb_test");
    expect(providerAlbumUrl("youtube-music", "OLAK5uy_test")).toBe("https://music.youtube.com/playlist?list=OLAK5uy_test");
    expect(providerAlbumUrl("deezer", "42")).toBe("https://www.deezer.com/album/42");
    expect(providerAlbumUrl("soundcloud", "1891733180")).toBeNull();
    expect(providerAlbumUrl(
      "soundcloud",
      "1891733180",
      "https://soundcloud.com/bastilleuk/sets/ampersand",
    )).toBe("https://soundcloud.com/bastilleuk/sets/ampersand");
    expect(providerAlbumUrl("soundcloud", "1891733180", "javascript:alert(1)"))
      .toBeNull();
    expect(providerAlbumUrl("soundcloud", "1891733180", "https://user:secret@soundcloud.com/private"))
      .toBeNull();
    expect(providerAlbumUrl("tidal", "394045534", "https://soundcloud.com/phishing"))
      .toBe("https://tidal.com/browse/album/394045534");
    expect(providerAlbumUrl("deezer", "42", "https://www.deezer.evil.example/phishing"))
      .toBe("https://www.deezer.com/album/42");
    expect(providerMarkFor("soundcloud")?.src).toBe("/assets/images/soundcloud_icon.svg");
    expect(providerVideoUrl("youtube-music", "dQw4w9WgXcQ")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(providerTrackUrl("tidal", "394045534")).toBe("https://tidal.com/browse/track/394045534");
    expect(providerTrackUrl("soundcloud", "26282908")).toBeNull();
  });
});
