import { useQuery } from "@tanstack/react-query";
import { api } from "@/services/api";
import { useDebouncedQueryInvalidation } from "@/hooks/useDebouncedQueryInvalidation";
import { ACTIVITY_REFRESH_EVENT } from "@/utils/appEvents";

const navBadgesQueryKey = ["navBadges"] as const;

/** Unmapped-file count and health for the nav. The health snapshot is cached server-side for 10 s. */
export function useNavBadges() {
  useDebouncedQueryInvalidation({
    queryKeys: [navBadgesQueryKey],
    globalEvents: ["file.added", "file.deleted", "library.updated", "config.updated"],
    windowEvents: [ACTIVITY_REFRESH_EVENT],
    debounceMs: 1_000,
  });

  const { data } = useQuery({
    queryKey: navBadgesQueryKey,
    queryFn: () => api.getNavBadges(),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  return {
    unmappedFiles: data?.unmappedFiles ?? 0,
    health: data?.health ?? "healthy",
  };
}
