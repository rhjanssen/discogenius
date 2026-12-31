import { useState, useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type ArtistLibraryScope } from "@/services/api";
import { describeRemovedFiles } from "@/hooks/useAlbumMonitoring";
import { useToast } from "@/hooks/useToast";
import type { SearchResponseContract, SearchResultContract } from "@contracts/catalog";
import { formatDurationSeconds } from "@/utils/format";
import {
    clearOptimisticMonitorState,
    dispatchActivityRefresh,
    dispatchLibraryUpdated,
    dispatchMonitorStateChanged,
    setOptimisticMonitorState,
} from "@/utils/appEvents";

export interface SearchResultItem {
    id: string;
    providerId: string;
    name: string;
    imageUrl: string | null;
    type: 'artist' | 'album' | 'track' | 'video';
    subtitle?: string;
    monitored?: boolean;
    inLibrary?: boolean;
    imageId?: string;
}

export interface SearchResults {
    artists: SearchResultItem[];
    albums: SearchResultItem[];
    tracks: SearchResultItem[];
    videos: SearchResultItem[];
    topResult?: SearchResultItem;
}

/** The library leg reads the local index; the catalog leg asks the remote catalog. */
export type SearchLeg = 'library' | 'catalog';

function isIgnorableSearchError(error: any): boolean {
    const isHidden = typeof document !== 'undefined' && document.visibilityState !== 'visible';
    const isFailedFetch = String(error?.message || '').includes('Failed to fetch');
    // Intentional aborts: a new query was typed, the panel unmounted, or the tab closed.
    return error?.name === 'AbortError' || (isFailedFetch && isHidden);
}

const searchWords = (text: string) =>
    text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The item that explains most of the query: "bastille bad blood" is the album,
 * "bastille" the artist. On a tie an exact name wins, then the first item.
 */
export function bestMatch(items: SearchResultItem[], query: string): SearchResultItem | undefined {
    const wanted = [...new Set(searchWords(query))];
    let best: { item: SearchResultItem; score: number } | undefined;
    for (const item of items) {
        const name = searchWords(item.name);
        const known = new Set([...name, ...searchWords(item.subtitle ?? "")]);
        const covered = wanted.filter((word) => known.has(word)).length;
        const exactName = name.length > 0 && name.every((word) => wanted.includes(word)) ? 0.5 : 0;
        const score = covered + exactName;
        if (!best || score > best.score) best = { item, score };
    }
    return best?.item;
}

export const useSearch = () => {
    const queryClient = useQueryClient();
    const [searchResults, setSearchResults] = useState<SearchResults>({
        artists: [],
        albums: [],
        tracks: [],
        videos: [],
    });
    const [isSearching, setIsSearching] = useState(false);
    const [failedLegs, setFailedLegs] = useState<SearchLeg[]>([]);
    const { toast } = useToast();
    const toastRef = useRef(toast);
    const searchAbortRef = useRef<AbortController | null>(null);
    const latestSearchIdRef = useRef(0);

    useEffect(() => {
        toastRef.current = toast;
    }, [toast]);

    useEffect(() => {
        return () => {
            searchAbortRef.current?.abort();
        };
    }, []);

    const syncOptimisticMonitorState = useCallback((item: SearchResultItem, monitored: boolean) => {
        const detail = {
            type: item.type,
            providerId: item.providerId,
            monitored,
        } as const;

        setOptimisticMonitorState(detail);
        dispatchMonitorStateChanged(detail);
    }, []);

    const reconcileMonitorQueries = useCallback((item: SearchResultItem) => {
        queryClient.invalidateQueries({ queryKey: [item.type, item.providerId] });

        if (item.type === 'artist') {
            queryClient.invalidateQueries({ queryKey: ["artistPage", item.providerId] });
        } else if (item.type === 'album') {
            queryClient.invalidateQueries({ queryKey: ["albumPage", item.providerId] });
        }

        queryClient.invalidateQueries({ queryKey: ["artists"] });
        queryClient.invalidateQueries({ queryKey: ["albums"] });
        queryClient.invalidateQueries({ queryKey: ["tracks"] });
        queryClient.invalidateQueries({ queryKey: ["videos"] });
        queryClient.invalidateQueries({ queryKey: ["libraryStats"] });
    }, [queryClient]);

    const search = useCallback(async (
        query: string,
    ) => {
        if (!query.trim()) {
            searchAbortRef.current?.abort();
            setSearchResults({ artists: [], albums: [], tracks: [], videos: [] });
            setFailedLegs([]);
            setIsSearching(false);
            return;
        }

        // Cancel in-flight request to prevent race conditions / stale error toasts.
        searchAbortRef.current?.abort();
        const controller = new AbortController();
        searchAbortRef.current = controller;
        const searchId = ++latestSearchIdRef.current;

        setIsSearching(true);
        setFailedLegs([]);
        try {
            const formatItem = (item: SearchResultContract, type: 'artist' | 'album' | 'track' | 'video'): SearchResultItem => {
                const getYear = (date?: string | null) => {
                    if (!date) return '';
                    const match = /^(\d{4})/.exec(String(date).trim());
                    return match ? match[1] : '';
                };

                const typeLabel = type.charAt(0).toUpperCase() + type.slice(1);
                const artistPart = item.subtitle || undefined;

                let infoPart = undefined;
                if (type === 'track' && item.duration !== undefined) infoPart = formatDurationSeconds(item.duration);
                if (type === 'video' && item.duration !== undefined) infoPart = formatDurationSeconds(item.duration);
                if (type === 'album') infoPart = getYear(item.release_date);

                const parts = [typeLabel];
                if (artistPart) parts.push(artistPart);
                if (infoPart) parts.push(infoPart);

                return {
                    id: String(item.id),
                    providerId: item.id?.toString(),
                    name: item.name,
                    imageUrl: null,
                    type,
                    subtitle: parts.join(' · '),
                    monitored: !!item.monitored,
                    inLibrary: !!item.in_library,
                    imageId: item.imageId || undefined,
                };
            };

            let local: Omit<SearchResults, 'topResult'> | null = null;
            let remoteArtists: SearchResultItem[] = [];
            let remoteAlbums: SearchResultItem[] = [];
            const paint = () => {
                if (searchId !== latestSearchIdRef.current) return;
                const base = local ?? { artists: [], albums: [], tracks: [], videos: [] };
                const mergeById = (items: SearchResultItem[], extra: SearchResultItem[]) => {
                    const extraById = new Map(extra.map((item) => [item.id, item]));
                    const seen = new Set(items.map((item) => item.id));
                    return [
                        // Of an artist nobody follows, the picture and description are only in the catalog.
                        ...items.map((item) => {
                            const found = extraById.get(item.id);
                            return !found || item.inLibrary
                                ? item
                                : { ...item, imageId: found.imageId ?? item.imageId, subtitle: found.subtitle };
                        }),
                        ...extra.filter((item) => !seen.has(item.id)),
                    ];
                };
                const artists = mergeById(base.artists, remoteArtists);
                const albums = mergeById(base.albums, remoteAlbums);
                setSearchResults({
                    artists,
                    albums,
                    tracks: base.tracks,
                    videos: base.videos,
                    topResult: bestMatch([...artists, ...albums, ...base.tracks, ...base.videos], query),
                });
            };

            // Local hits and remote catalog discovery (Add New) run in
            // parallel; whichever answers first paints, the other merges in.
            const localLeg = api.search(
                query,
                ['artists', 'albums', 'tracks', 'videos'],
                10,
                controller.signal,
                { remote: false },
            ).then((localData: SearchResponseContract) => {
                local = {
                    artists: (localData.results.artists || []).map((i) => formatItem(i, 'artist')),
                    albums: (localData.results.albums || []).map((i) => formatItem(i, 'album')),
                    tracks: (localData.results.tracks || []).map((i) => formatItem(i, 'track')),
                    videos: (localData.results.videos || []).map((i) => formatItem(i, 'video')),
                };
                paint();
                if (searchId === latestSearchIdRef.current) setIsSearching(false);
            });
            const remoteLeg = api.search(
                query,
                ['artists', 'albums'],
                10,
                controller.signal,
                { remote: true, local: false },
            ).then((remoteData: SearchResponseContract) => {
                remoteArtists = (remoteData.results.artists || []).map((i) => formatItem(i, 'artist'));
                remoteAlbums = (remoteData.results.albums || []).map((i) => formatItem(i, 'album'));
                paint();
            });

            const [localResult, remoteResult] = await Promise.allSettled([localLeg, remoteLeg]);
            if (searchId !== latestSearchIdRef.current) return;
            const failed: SearchLeg[] = [];
            if (localResult.status === 'rejected' && !isIgnorableSearchError(localResult.reason)) failed.push('library');
            if (remoteResult.status === 'rejected' && !isIgnorableSearchError(remoteResult.reason)) failed.push('catalog');
            // Neither leg painted, so drop the previous query's results.
            if (localResult.status === 'rejected' && remoteResult.status === 'rejected') {
                setSearchResults({ artists: [], albums: [], tracks: [], videos: [] });
            }
            setFailedLegs(failed);
        } finally {
            if (searchId === latestSearchIdRef.current) {
                setIsSearching(false);
            }
        }
    }, []);

    const addItem = useCallback(async (
        item: SearchResultItem,
        artistScope?: ArtistLibraryScope,
        artistPolicy: "all" | "new" | "none" = "all",
    ) => {
        const previousMonitored = Boolean(item.monitored);
        const previousInLibrary = Boolean(item.inLibrary);

        // Optimistically update monitored status immediately
        setSearchResults(prev => {
            const updateList = (list: SearchResultItem[]) =>
                list.map(i => i.providerId === item.providerId ? { ...i, monitored: true, inLibrary: true } : i);

            return {
                ...prev,
                artists: updateList(prev.artists),
                albums: updateList(prev.albums),
                tracks: updateList(prev.tracks),
                videos: updateList(prev.videos),
                topResult: prev.topResult?.providerId === item.providerId
                    ? { ...prev.topResult, monitored: true, inLibrary: true }
                    : prev.topResult
            };
        });

        syncOptimisticMonitorState(item, true);

        try {
            // Use the monitor endpoints for explicit "Monitor" action
            // These handle fetching data + setting monitor flags in one call
            switch (item.type) {
                case 'artist':
                    if (!artistScope) throw new Error("Choose at least one library for this artist.");
                    await api.monitorArtist(item.providerId, artistScope, item.name);
                    if (artistPolicy !== "all") {
                        await api.setArtistPolicy(item.providerId, artistPolicy, artistScope);
                    }
                    toastRef.current({
                        title: "Artist monitored",
                        description: `${item.name} is now being monitored`,
                    });
                    break;
                case 'album':
                    await api.setAlbumMonitored(item.providerId, true);
                    toastRef.current({
                        title: "Album monitored",
                        description: `${item.name} is now being monitored`,
                    });
                    break;
                case 'video':
                    if (item.inLibrary) {
                        await api.updateVideo(item.providerId, { monitored: true });
                    } else {
                        await api.addVideo(item.providerId);
                    }
                    toastRef.current({
                        title: "Video monitored",
                        description: `${item.name} is now being monitored`,
                    });
                    break;
            }

            reconcileMonitorQueries(item);
            dispatchLibraryUpdated();
            dispatchActivityRefresh();

        } catch (error: any) {
            console.error('Add item error:', error);
            toastRef.current({
                title: "Failed to add item",
                description: error.message,
                variant: "destructive",
            });

            // Revert optimistic update on error
            setSearchResults(prev => {
                const updateList = (list: SearchResultItem[]) =>
                    list.map(i => i.providerId === item.providerId ? { ...i, monitored: previousMonitored, inLibrary: previousInLibrary } : i);

                return {
                    ...prev,
                    artists: updateList(prev.artists),
                    albums: updateList(prev.albums),
                    tracks: updateList(prev.tracks),
                    videos: updateList(prev.videos),
                    topResult: prev.topResult?.providerId === item.providerId
                        ? { ...prev.topResult, monitored: previousMonitored, inLibrary: previousInLibrary }
                        : prev.topResult
                };
            });

            if (previousMonitored) {
                syncOptimisticMonitorState(item, true);
            } else {
                clearOptimisticMonitorState(item.type, item.providerId);
                dispatchMonitorStateChanged({
                    type: item.type,
                    providerId: item.providerId,
                    monitored: false,
                });
            }
        }
    }, [reconcileMonitorQueries, syncOptimisticMonitorState]);

    const removeItem = useCallback(async (item: SearchResultItem, artistScope?: ArtistLibraryScope) => {
        const previousMonitored = Boolean(item.monitored);

        // Optimistically update monitoring while the explicit library mutation runs.
        setSearchResults(prev => {
            const updateList = (list: SearchResultItem[]) =>
                list.map(i => i.providerId === item.providerId ? { ...i, monitored: false } : i);

            return {
                ...prev,
                artists: updateList(prev.artists),
                albums: updateList(prev.albums),
                tracks: updateList(prev.tracks),
                videos: updateList(prev.videos),
                topResult: prev.topResult?.providerId === item.providerId
                    ? { ...prev.topResult, monitored: false }
                    : prev.topResult
            };
        });

        syncOptimisticMonitorState(item, false);

        try {
            let resultingMonitored = false;
            let removedText: string | undefined;
            switch (item.type) {
                case 'artist':
                    if (!artistScope) throw new Error("Choose at least one library for this artist.");
                    resultingMonitored = Boolean((await api.updateArtist(item.providerId, {
                        monitored: false,
                        ...artistScope,
                    }) as { monitored?: boolean })?.monitored);
                    break;
                case 'album':
                    removedText = describeRemovedFiles(await api.setAlbumMonitored(item.providerId, false));
                    break;
                case 'video':
                    await api.updateVideo(item.providerId, { monitored: false });
                    break;
            }

            if (item.type === "artist" && resultingMonitored) {
                setSearchResults(prev => {
                    const updateList = (list: SearchResultItem[]) => list.map(i => (
                        i.providerId === item.providerId ? { ...i, monitored: true, inLibrary: true } : i
                    ));
                    return {
                        ...prev,
                        artists: updateList(prev.artists),
                        albums: updateList(prev.albums),
                        tracks: updateList(prev.tracks),
                        videos: updateList(prev.videos),
                        topResult: prev.topResult?.providerId === item.providerId
                            ? { ...prev.topResult, monitored: true, inLibrary: true }
                            : prev.topResult,
                    };
                });
                syncOptimisticMonitorState(item, true);
            }

            toastRef.current({
                title: item.type === "artist" ? "Artist libraries updated" : "Item unmonitored",
                description: resultingMonitored
                    ? `${item.name} remains monitored in another library.`
                    : [`${item.name} is no longer being monitored.`, removedText].filter(Boolean).join(" "),
            });

            reconcileMonitorQueries(item);
            dispatchLibraryUpdated();
            dispatchActivityRefresh();

        } catch (error: any) {
            console.error('Unmonitor item error:', error);
            toastRef.current({
                title: "Failed to unmonitor item",
                description: error.message,
                variant: "destructive",
            });

            // Revert optimistic update on error
            setSearchResults(prev => {
                const updateList = (list: SearchResultItem[]) =>
                    list.map(i => i.providerId === item.providerId ? { ...i, monitored: true } : i);

                return {
                    ...prev,
                    artists: updateList(prev.artists),
                    albums: updateList(prev.albums),
                    tracks: updateList(prev.tracks),
                    videos: updateList(prev.videos),
                    topResult: prev.topResult?.providerId === item.providerId
                        ? { ...prev.topResult, monitored: true }
                        : prev.topResult
                };
            });

            if (previousMonitored) {
                syncOptimisticMonitorState(item, true);
            } else {
                clearOptimisticMonitorState(item.type, item.providerId);
            }
        }
    }, [reconcileMonitorQueries, syncOptimisticMonitorState]);

    return {
        searchResults,
        isSearching,
        failedLegs,
        search,
        addItem,
        removeItem,
    };
};
