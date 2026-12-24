import type { ProviderListSummary } from "./streaming-provider.js";

/** The other lists of a service stay available when it does not answer this. */
export async function summarizeFavorites(service: string, load: () => Promise<ProviderListSummary>): Promise<ProviderListSummary | null> {
  try {
    return await load();
  } catch (error) {
    console.warn(`[Playlists] ${service} did not count the favorite tracks:`, error instanceof Error ? error.message : error);
    return null;
  }
}
