/** `other_quality`: the service has the music, but not in the quality it listed. */
export type ProviderUnavailableStatus = "unavailable" | "needs_cookies" | "other_quality";

/** A provider positively rejected an exact resource, rather than a network attempt. */
export class ProviderUnavailableError extends Error {
    constructor(
        readonly provider: string,
        readonly entityType: "track" | "album" | "video",
        readonly providerId: string,
        message: string,
        readonly availability: ProviderUnavailableStatus = "unavailable",
    ) {
        super(message);
        this.name = "ProviderUnavailableError";
    }
}
