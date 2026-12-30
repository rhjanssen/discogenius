import { PAGE_TIMEOUT_MS } from "@/utils/pageTimeout";
import { useQuery } from "@tanstack/react-query";
import { api, retryOnceUnlessNotFound } from "@/services/api";
import { useDebouncedQueryInvalidation } from "@/hooks/useDebouncedQueryInvalidation";
import { LIBRARY_UPDATED_EVENT } from "@/utils/appEvents";

const ARTIST_PAGE_GLOBAL_EVENTS = [
    "artist.metadata.ready",
    "artist.scanned",
    "artist.refresh.complete",
    "artist.curated",
    "file.added",
    "file.deleted",
    "file.upgraded",
] as const;

export function useArtistPage(artistId: string | undefined) {
    useDebouncedQueryInvalidation({
        queryKeys: [["artistPage", artistId]],
        globalEvents: [...ARTIST_PAGE_GLOBAL_EVENTS],
        windowEvents: [LIBRARY_UPDATED_EVENT],
        enabled: Boolean(artistId),
        debounceMs: 400,
    });

    const summaryQuery = useQuery<any>({
        queryKey: ["artistPage", artistId, "identity"],
        queryFn: async ({ signal }) => {
            if (!artistId) throw new Error("Artist ID is required");
            return api.getArtistPage(artistId, {
                section: "identity",
                signal,
                timeoutMs: PAGE_TIMEOUT_MS,
            });
        },
        enabled: Boolean(artistId),
        refetchOnWindowFocus: false,
        staleTime: 30_000,
        retry: retryOnceUnlessNotFound,
    });

    const albumsQuery = useQuery<any>({
        queryKey: ["artistPage", artistId, "albums"],
        queryFn: async ({ signal }) => api.getArtistPage(artistId!, {
            section: "albums",
            signal,
            timeoutMs: PAGE_TIMEOUT_MS,
        }),
        enabled: Boolean(artistId) && summaryQuery.isSuccess,
        refetchOnWindowFocus: false,
        staleTime: 30_000,
        retry: retryOnceUnlessNotFound,
    });

    // Albums, tracks, and videos all wait on identity so the header paints
    // first, then load together. Tracks used to wait for albums because that
    // section stalled the API for tens of seconds; once albums is a bounded
    // artist-scoped read, serializing the rest only delays the page.
    const tracksQuery = useQuery<any>({
        queryKey: ["artistPage", artistId, "tracks"],
        queryFn: async ({ signal }) => api.getArtistPage(artistId!, {
            section: "tracks",
            signal,
            timeoutMs: PAGE_TIMEOUT_MS,
        }),
        enabled: Boolean(artistId) && summaryQuery.isSuccess,
        refetchOnWindowFocus: false,
        staleTime: 30_000,
        retry: retryOnceUnlessNotFound,
    });

    const videosQuery = useQuery<any>({
        queryKey: ["artistPage", artistId, "videos"],
        queryFn: async ({ signal }) => api.getArtistPage(artistId!, {
            section: "videos",
            signal,
            timeoutMs: PAGE_TIMEOUT_MS,
        }),
        enabled: Boolean(artistId) && summaryQuery.isSuccess,
        refetchOnWindowFocus: false,
        staleTime: 30_000,
        retry: retryOnceUnlessNotFound,
    });

    const data = summaryQuery.data
        ? {
            ...summaryQuery.data,
            ...albumsQuery.data,
            artist: {
                ...summaryQuery.data.artist,
                ...(albumsQuery.data?.artist || {}),
            },
            // In the order of the page. A section waits for the ones above it, or
            // it would be pushed down while somebody is reading it.
            rows: [
                ...(albumsQuery.data?.rows || []),
                ...(!albumsQuery.isLoading && tracksQuery.data?.rows || []),
                ...(!albumsQuery.isLoading && !tracksQuery.isLoading && videosQuery.data?.rows || []),
            ],
        }
        : undefined;

    return {
        ...summaryQuery,
        data,
        // The identity response is intentionally fast. Render the artist
        // header as soon as it arrives while the larger catalog sections load
        // below it; callers use isContentLoading to suppress the empty state.
        isLoading: summaryQuery.isLoading,
        isContentLoading: (
            summaryQuery.isSuccess
            && (albumsQuery.isLoading || tracksQuery.isLoading || videosQuery.isLoading)
        ),
        isFetching: summaryQuery.isFetching || albumsQuery.isFetching || tracksQuery.isFetching || videosQuery.isFetching,
        refetch: async () => {
            const [summary] = await Promise.all([
                summaryQuery.refetch(),
                albumsQuery.refetch(),
                tracksQuery.refetch(),
                videosQuery.refetch(),
            ]);
            return summary;
        },
    };
}
