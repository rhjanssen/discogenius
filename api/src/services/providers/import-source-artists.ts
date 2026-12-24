import type {
  ProviderArtist,
  ProviderImportSelection,
  ProviderTrack,
  StreamingProvider,
} from "./streaming-provider.js";

export function canImportArtists(provider: StreamingProvider): boolean {
  return Boolean(provider.listImportSources && (provider.getArtistsForImportSource || provider.getTracksForImportSource));
}

function artistsOfTracks(tracks: ProviderTrack[]): ProviderArtist[] {
  const artists = new Map<string, ProviderArtist>();
  for (const track of tracks) {
    for (const artist of track.artists ?? [track.artist]) {
      const key = artist.providerId || artist.name.trim().toLowerCase();
      if (key && !artists.has(key)) artists.set(key, artist);
    }
  }
  return [...artists.values()];
}

/** The artists behind an import source: followed artists as they are, for a list of tracks everybody on it. */
export async function getImportSourceArtists(
  provider: StreamingProvider,
  selection: ProviderImportSelection,
): Promise<ProviderArtist[]> {
  const isArtistList = selection.category === "followed-artists" || selection.category === "library-artists";
  if (isArtistList && provider.getArtistsForImportSource) return provider.getArtistsForImportSource(selection);
  if (!isArtistList && provider.getTracksForImportSource) return artistsOfTracks(await provider.getTracksForImportSource(selection));
  throw new Error(`${provider.name} does not support import source: ${selection.category}`);
}
