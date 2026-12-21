export const LIBRARY_TABS = [
  { key: "artists", path: "/", label: "Artists" },
  { key: "albums", path: "/albums", label: "Albums" },
  { key: "tracks", path: "/tracks", label: "Tracks" },
  { key: "videos", path: "/videos", label: "Videos" },
] as const;

export type LibraryTabKey = (typeof LIBRARY_TABS)[number]["key"];
