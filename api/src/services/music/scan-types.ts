export enum AlbumRefreshLevel {
    NONE = 0,
    OFFER = 1,
    METADATA = 2,
    DETAILS = 3,
}

export interface RefreshOptions {
    monitorArtist?: boolean;
    monitorAlbums?: boolean;
    hydrateCatalog?: boolean;
    hydrateAlbumTracks?: boolean;
    resolveMusicBrainz?: boolean;
    /** Also asks the services again for what they had or missed before. */
    forceUpdate?: boolean;
    trigger?: number;
    forceAlbumUpdate?: boolean;
    /**
     * Provider module that sourced the item being seeded/refreshed. Seeding a
     * cross-provider item (e.g. a video offer resolved to a non-default
     * provider) must query that provider's catalog, not the default one.
     */
    provider?: string;
    progress?: (event: ArtistScanProgressEvent) => void;
}

export interface ArtistRefreshResult {
    artistMbid: string | null;
    shouldHydrateCatalog: boolean;
    metadataChanged: boolean;
    isNewArtist: boolean;
}

export type ArtistScanProgressEvent =
    | { kind: "status"; message: string }
    | { kind: "albums_total"; total: number }
    | { kind: "album"; index: number; total: number; albumId: string; title: string; created: boolean }
    | { kind: "album_tracks"; index: number; total: number; albumId: string; title: string }
    | { kind: "matching"; index: number; total: number; message: string }
    /** One provider entered a phase that makes no other progress report. The
     * providers run concurrently, so naming the provider is what makes a stall
     * attributable. */
    | { kind: "provider_phase"; message: string };
