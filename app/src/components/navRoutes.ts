export type NavBadgeKey = "queue" | "unmapped" | "health";

export interface NavLeaf {
  value: string;
  label: string;
  badge?: NavBadgeKey;
}

export interface NavSection {
  label: string;
  items: readonly NavLeaf[];
}

/** The nav, flat under section headers. A destination is listed only once its page exists. */
export const navSections: readonly NavSection[] = [
  {
    label: "Library",
    items: [
      { value: "/", label: "Artists" },
      { value: "/albums", label: "Albums" },
      { value: "/tracks", label: "Tracks" },
      { value: "/videos", label: "Videos" },
    ],
  },
  {
    label: "Add music",
    items: [
      { value: "/discover", label: "Discover" },
      { value: "/playlists", label: "Playlists" },
      { value: "/wanted/missing", label: "Missing" },
      { value: "/unmapped", label: "Unmapped files", badge: "unmapped" },
    ],
  },
  {
    label: "Activity",
    items: [
      { value: "/activity/queue", label: "Queue", badge: "queue" },
      { value: "/activity/history", label: "History" },
    ],
  },
  {
    label: "System",
    items: [
      { value: "/system/tasks", label: "Tasks" },
      { value: "/system/backups", label: "Backups" },
      { value: "/system/status", label: "Status", badge: "health" },
      { value: "/settings", label: "Settings" },
    ],
  },
];

const navLeaves = navSections.flatMap((section) => section.items);

/** Every path the nav can navigate to. */
export const navDestinations: string[] = navLeaves.map((leaf) => leaf.value);

const detailPages = [
  { prefix: "/artist/", label: "Artist", nav: "/" },
  { prefix: "/album/", label: "Album", nav: "/albums" },
  { prefix: "/video/", label: "Video", nav: "/videos" },
  { prefix: "/playlists/", label: "Playlist", nav: "/playlists" },
  { prefix: "/settings/", label: "Settings", nav: "/settings" },
];

/** The nav item to highlight; a page beneath a destination highlights that destination. */
export function resolveActiveNav(pathname: string): string {
  if (navDestinations.includes(pathname)) return pathname;
  return detailPages.find((page) => pathname.startsWith(page.prefix))?.nav ?? "";
}

export function routeLabel(pathname: string): string {
  if (pathname === "/system/status") return "System status";
  if (pathname === "/auth") return "Connect a service";
  if (pathname === "/login") return "Sign in";
  return navLeaves.find((leaf) => leaf.value === pathname)?.label
    ?? detailPages.find((page) => pathname.startsWith(page.prefix))?.label
    ?? "Page not found";
}
