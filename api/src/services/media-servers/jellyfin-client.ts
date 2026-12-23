export interface JellyfinAlbum {
  id: string;
  name: string;
  path?: string;
  releaseMbid: string | null;
}

const REQUEST_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 120_000;

export class JellyfinClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.apiKey = apiKey.trim();
  }

  private async request<T = unknown>(
    method: "GET" | "POST",
    endpointPath: string,
    body?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T | null> {
    if (!this.baseUrl || !this.apiKey) {
      throw new Error("Jellyfin URL and API key are required");
    }
    const url = `${this.baseUrl}${endpointPath}`;
    const response = await fetch(url, {
      method,
      headers: {
        "X-Emby-Token": this.apiKey,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Jellyfin ${method} ${endpointPath} failed with HTTP ${response.status}`);
    }
    const text = await response.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  async getLibraries(): Promise<Array<{ title: string; locations: string[] }>> {
    const libraries = await this.request<Array<{ Name?: string; Locations?: string[] }>>("GET", "/Library/VirtualFolders") ?? [];
    return libraries.map((library) => ({ title: String(library.Name), locations: library.Locations ?? [] }));
  }

  /** Jellyfin looks up the library itself and refreshes only these folders. */
  async notifyFoldersChanged(folders: string[]): Promise<void> {
    await this.request("POST", "/Library/Media/Updated", {
      Updates: folders.map((Path) => ({ Path, UpdateType: "Modified" })),
    });
  }

  async listAlbums(): Promise<JellyfinAlbum[]> {
    const data = await this.request<{
      Items?: Array<{ Id?: string; Name?: string; Path?: string; ProviderIds?: Record<string, string | undefined> }>;
    }>("GET", "/Items?Recursive=true&IncludeItemTypes=MusicAlbum&Fields=ProviderIds,Path", undefined, LIST_TIMEOUT_MS);
    return (data?.Items ?? []).flatMap((item) => item.Id ? [{
      id: item.Id,
      name: String(item.Name ?? ""),
      path: item.Path,
      releaseMbid: item.ProviderIds?.MusicBrainzAlbum ?? null,
    }] : []);
  }

  /** Forget what it knows of the album and read the tags and NFO files again. */
  async readAgain(itemId: string): Promise<void> {
    await this.request(
      "POST",
      `/Items/${encodeURIComponent(itemId)}/Refresh?Recursive=true&MetadataRefreshMode=FullRefresh&ReplaceAllMetadata=true`,
    );
  }
}
