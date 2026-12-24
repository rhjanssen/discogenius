import { db } from "../../database.js";
import { streamingProviderManager } from "../../providers/index.js";
import type { FindTrackCommand } from "../commands/command-bodies.js";
import { CommandNames } from "../commands/command-names.js";
import { buildStreamingMediaUrl } from "../download/download-routing.js";
import { DownloadWaitQueue, type DownloadWaitEnqueueResult } from "../download/download-wait-queue.js";
import { ensureAlbumInCatalog } from "../metadata/album-hydration.js";
import { resolveTrackDownloadOffer } from "../metadata/provider-track-resolver.js";
import { resolveEnabledAudioLibraryTarget } from "./acquisition-download-command.js";
import { RefreshArtistService } from "./refresh-artist-service.js";

type Slot = "stereo" | "spatial";
export type TrackOffer = { provider: string; providerTrackId: string; slot: string; quality: string | null };
type RequestedTrack = Pick<FindTrackCommand, "releaseGroupMbid" | "canonicalTrackMbid" | "canonicalRecordingMbid">;
type TrackIds = { [Key in keyof RequestedTrack]: string | null };

/** The enabled audio libraries, the stereo one first: a track asked for on its own goes there when it can. */
export function audioLibraries(): Array<{ libraryId: number; rootPath: string; slot: Slot }> {
    const ids = db.prepare("SELECT id FROM Libraries WHERE enabled = 1 ORDER BY id").pluck().all() as number[];
    return ids
        .map((id) => resolveEnabledAudioLibraryTarget(db, id))
        .filter((target): target is NonNullable<typeof target> => target !== null)
        .sort((left, right) => Number(left.slot === "spatial") - Number(right.slot === "spatial"));
}

export function findTrackOffer(
    track: TrackIds,
    wanted: { provider?: string | null; slot?: string | null } = {},
): Promise<TrackOffer | null> {
    const slots = [...new Set(audioLibraries().map((library) => library.slot))];
    return resolveTrackDownloadOffer({
        ...track,
        provider: wanted.provider,
        slots: wanted.slot ? slots.filter((slot) => slot === wanted.slot) : slots,
        providerOrder: streamingProviderManager.getProviderPriority(),
    });
}

/** The formats a service has of one track, for a caller that already knows which provider track it wants. */
function slotOfProviderTrack(provider: string, providerTrackId: string): Slot {
    const classes = db.prepare(`
        SELECT DISTINCT variant.quality_class
        FROM ProviderItems item
        JOIN ProviderItemAudioVariants variant ON variant.provider_item_id = item.id
        WHERE item.provider = ? AND item.entity_type = 'track' AND item.provider_id = ?
          AND variant.availability = 'available'
    `).pluck().all(provider, providerTrackId) as string[];
    return classes.length > 0 && classes.every((quality) => quality === "spatial") ? "spatial" : "stereo";
}

/** Put one track at the front of the download queue, for the library that keeps its format. */
export function queueTrackDownload(
    offer: Omit<TrackOffer, "slot"> & { slot?: string | null },
    payload: Record<string, unknown>,
): DownloadWaitEnqueueResult {
    const slot = offer.slot ?? slotOfProviderTrack(offer.provider, offer.providerTrackId);
    const library = audioLibraries().find((candidate) => candidate.slot === slot);
    if (!library) {
        throw Object.assign(new Error(`No enabled library keeps ${slot} music.`), { status: 409 });
    }
    const text = (value: unknown) => typeof value === "string" ? value : null;
    const quality = text(payload.quality) ?? offer.quality;
    return DownloadWaitQueue.enqueue({
        refKey: offer.providerTrackId,
        mediaKind: "track",
        commandName: CommandNames.DownloadTrack,
        provider: offer.provider,
        providerId: offer.providerTrackId,
        artistId: text(payload.artistId),
        albumId: text(payload.albumId),
        title: text(payload.title),
        artist: text(payload.artist),
        cover: text(payload.cover),
        quality,
        slot,
        payload: {
            ...payload,
            type: "track",
            provider: offer.provider,
            providerId: offer.providerTrackId,
            url: text(payload.url) ?? buildStreamingMediaUrl("track", offer.providerTrackId, offer.provider),
            quality,
            slot,
            libraryId: library.libraryId,
        },
        position: "front",
    });
}

/**
 * Ask the services what they have of an artist nobody looked up yet. The artist
 * is not followed: only the requested track is downloaded.
 */
export async function lookUpTrackOffer(
    track: RequestedTrack,
    progress: (message: string) => void,
): Promise<TrackOffer | null> {
    const known = await findTrackOffer(track);
    if (known) return known;
    await ensureAlbumInCatalog(track.releaseGroupMbid);
    const artist = db.prepare("SELECT artist_mbid FROM Albums WHERE mbid = ?").get(track.releaseGroupMbid) as
        { artist_mbid: string } | undefined;
    if (!artist) throw new Error("This album is not in the catalogue.");
    const options = {
        progress: (event: { kind: string; message?: string }) => {
            if (event.message) progress(event.message);
        },
    };
    await RefreshArtistService.refreshArtist(artist.artist_mbid, { ...options, deferProviderMatching: true });
    await RefreshArtistService.matchArtistProviders(artist.artist_mbid, artist.artist_mbid, options, true);
    return findTrackOffer(track);
}
