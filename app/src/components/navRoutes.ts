export type NavCategoryKey = "library" | "activity" | "system";
export type NavBadgeKey = "queue" | "unmapped" | "health";

export interface NavLeaf {
  value: string;
  label: string;
  badge?: NavBadgeKey;
}

/**
 * The nav tree. A destination is listed only once its page exists (vision
 * §3.1); Wanted, Discover and Lists return when they ship.
 */
export type NavEntry =
  | { kind: "category"; value: NavCategoryKey; label: string; badge?: NavBadgeKey; items: NavLeaf[] }
  | ({ kind: "item" } & NavLeaf)
  | { kind: "divider" };

export const navTree: readonly NavEntry[] = [
  {
    kind: "category",
    value: "library",
    label: "Library",
    items: [
      { value: "/", label: "Browse" },
      { value: "/unmapped", label: "Unmapped Files", badge: "unmapped" },
    ],
  },
  {
    kind: "category",
    value: "activity",
    label: "Activity",
    items: [
      { value: "/activity/queue", label: "Queue", badge: "queue" },
      { value: "/activity/history", label: "History" },
    ],
  },
  { kind: "divider" },
  { kind: "item", value: "/settings", label: "Settings" },
  {
    kind: "category",
    value: "system",
    label: "System",
    badge: "health",
    items: [{ value: "/system/status", label: "Status" }],
  },
];

/** Every path the nav can navigate to. */
export const navDestinations: string[] = navTree.flatMap((entry) => {
  if (entry.kind === "category") return entry.items.map((item) => item.value);
  if (entry.kind === "item") return [entry.value];
  return [];
});

export interface ActiveNavSelection {
  selectedValue: string;
  selectedCategoryValue?: NavCategoryKey;
}

export function resolveActiveNav(pathname: string): ActiveNavSelection {
  if (pathname === "/unmapped") {
    return { selectedValue: "/unmapped", selectedCategoryValue: "library" };
  }
  if (
    pathname === "/" ||
    pathname === "/library" ||
    pathname.startsWith("/artist/") ||
    pathname.startsWith("/album/") ||
    pathname.startsWith("/video/")
  ) {
    return { selectedValue: "/", selectedCategoryValue: "library" };
  }
  if (pathname === "/activity/queue" || pathname === "/activity" || pathname === "/dashboard") {
    return { selectedValue: "/activity/queue", selectedCategoryValue: "activity" };
  }
  if (pathname === "/activity/history") {
    return { selectedValue: "/activity/history", selectedCategoryValue: "activity" };
  }
  if (pathname === "/settings") {
    return { selectedValue: "/settings" };
  }
  if (pathname === "/system/status" || pathname === "/system") {
    return { selectedValue: "/system/status", selectedCategoryValue: "system" };
  }
  return { selectedValue: "" };
}

export function routeLabel(pathname: string): string {
  if (pathname === "/" || pathname === "/library") return "Library";
  if (pathname === "/unmapped") return "Unmapped Files";
  if (pathname === "/activity/queue" || pathname === "/dashboard") return "Activity Queue";
  if (pathname === "/activity/history") return "Activity History";
  if (pathname === "/settings") return "Settings";
  if (pathname === "/system/status") return "System status";
  if (pathname === "/auth") return "Provider authorization";
  if (pathname === "/login") return "Sign in";
  if (pathname.startsWith("/artist/")) return "Artist";
  if (pathname.startsWith("/album/")) return "Album";
  if (pathname.startsWith("/video/")) return "Video";
  return "Page not found";
}
