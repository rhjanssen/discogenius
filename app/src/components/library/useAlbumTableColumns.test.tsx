import { fireEvent, render, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAlbumTableColumns } from "./useAlbumTableColumns";

describe("useAlbumTableColumns", () => {
  it("keeps the library and artist album tables in one canonical relative order", () => {
    const library = renderHook(() => useAlbumTableColumns({
      showArtist: true,
      renderActions: () => null,
    }));
    const artist = renderHook(() => useAlbumTableColumns({
      renderActions: () => null,
    }));

    expect(library.result.current.map((column) => column.key)).toEqual([
      "thumb",
      "title",
      "artist",
      "year",
      "tracks",
      "quality",
      "localQuality",
      "actions",
    ]);
    expect(artist.result.current.map((column) => column.key)).toEqual([
      "thumb",
      "title",
      "year",
      "tracks",
      "quality",
      "localQuality",
      "actions",
    ]);
    expect(artist.result.current.map((column) => column.header)).toContain("Service");
    expect(artist.result.current.map((column) => column.header)).toContain("Local Files");
  });

  it("shows the placeholder instead of a broken picture", () => {
    const { result } = renderHook(() => useAlbumTableColumns({ renderActions: () => null }));
    const thumb = result.current.find((column) => column.key === "thumb")!;
    const { container } = render(<>{thumb.render({ id: 1, title: "Bad Blood", cover_art_url: "/media-cover/Albums/1/cover.jpg" }, 0)}</>);

    const picture = container.querySelector("img")!;
    expect(picture.getAttribute("src")).toBe("/media-cover/Albums/1/cover-250.jpg");
    fireEvent.error(picture);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });
});
