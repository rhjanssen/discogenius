export type NavCategoryKey = "library" | "wanted" | "activity" | "system";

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
  if (pathname === "/wanted/missing" || pathname === "/wanted") {
    return { selectedValue: "/wanted/missing", selectedCategoryValue: "wanted" };
  }
  if (pathname === "/wanted/upgrades") {
    return { selectedValue: "/wanted/upgrades", selectedCategoryValue: "wanted" };
  }
  if (pathname === "/activity/queue" || pathname === "/activity" || pathname === "/dashboard") {
    return { selectedValue: "/activity/queue", selectedCategoryValue: "activity" };
  }
  if (pathname === "/activity/history") {
    return { selectedValue: "/activity/history", selectedCategoryValue: "activity" };
  }
  if (pathname === "/activity/tasks") {
    return { selectedValue: "/activity/tasks", selectedCategoryValue: "activity" };
  }
  if (pathname === "/discover") {
    return { selectedValue: "/discover" };
  }
  if (pathname === "/playlists") {
    return { selectedValue: "/playlists" };
  }
  if (pathname === "/settings") {
    return { selectedValue: "/settings" };
  }
  if (pathname === "/system/status" || pathname === "/system") {
    return { selectedValue: "/system/status", selectedCategoryValue: "system" };
  }
  if (pathname === "/system/tasks") {
    return { selectedValue: "/system/tasks", selectedCategoryValue: "system" };
  }
  return { selectedValue: "" };
}

export function routeLabel(pathname: string): string {
  if (pathname === "/" || pathname === "/library") return "Library";
  if (pathname === "/unmapped") return "Unmapped Files";
  if (pathname === "/wanted/missing") return "Wanted Missing";
  if (pathname === "/wanted/upgrades") return "Wanted Upgrades";
  if (pathname === "/activity/queue" || pathname === "/dashboard") return "Activity Queue";
  if (pathname === "/activity/history") return "Activity History";
  if (pathname === "/activity/tasks") return "Activity Tasks";
  if (pathname === "/discover") return "Discover";
  if (pathname === "/playlists") return "Playlists";
  if (pathname === "/settings") return "Settings";
  if (pathname === "/system/status") return "System status";
  if (pathname === "/system/tasks") return "Scheduled Tasks";
  if (pathname === "/auth") return "Provider authorization";
  if (pathname === "/login") return "Sign in";
  if (pathname.startsWith("/artist/")) return "Artist";
  if (pathname.startsWith("/album/")) return "Album";
  if (pathname.startsWith("/video/")) return "Video";
  return "Page not found";
}
