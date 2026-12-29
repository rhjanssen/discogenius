export interface JellyfinAlbum {
  id: string;
  name: string;
  path?: string;
  releaseMbid: string | null;
}

export interface JellyfinAudioItem {
  id: string;
  path: string;
}

export interface JellyfinPlaylist {
  id: string;
  name: string;
  overview: string;
}

export interface JellyfinPlaylistItem {
  id: string;
  entryId: string;
}

export interface JellyfinUser {
  id: string;
  isAdmin: boolean;
  isDisabled: boolean;
}

const REQUEST_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 120_000;
const ITEM_PAGE_SIZE = 2_000;
const PLAYLIST_ID_CHUNK = 100;

export class JellyfinClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.apiKey = apiKey.trim();
  }

  private async request<T = unknown>(
    method: "GET" | "POST" | "DELETE",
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
        // Jellyfin 12+ disables legacy X-Emby-Token by default; send both for 10/11/12 compatibility.
        "X-Emby-Token": this.apiKey,
        Authorization: `MediaBrowser Token="${this.apiKey}"`,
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

  async listAlbums(options?: { isCancelled?: () => boolean }): Promise<JellyfinAlbum[]> {
    const out: JellyfinAlbum[] = [];
    for (let startIndex = 0; ; startIndex += ITEM_PAGE_SIZE) {
      if (options?.isCancelled?.()) break;
      const params = new URLSearchParams({
        Recursive: "true",
        IncludeItemTypes: "MusicAlbum",
        Fields: "ProviderIds,Path",
        StartIndex: String(startIndex),
        Limit: String(ITEM_PAGE_SIZE),
      });
      const data = await this.request<{
        Items?: Array<{ Id?: string; Name?: string; Path?: string; ProviderIds?: Record<string, string | undefined> }>;
        TotalRecordCount?: number;
      }>("GET", `/Items?${params.toString()}`, undefined, LIST_TIMEOUT_MS);
      const page = data?.Items ?? [];
      for (const item of page) {
        if (!item.Id) continue;
        out.push({
          id: item.Id,
          name: String(item.Name ?? ""),
          path: item.Path,
          releaseMbid: item.ProviderIds?.MusicBrainzAlbum ?? null,
        });
      }
      if (page.length === 0 || page.length < ITEM_PAGE_SIZE) break;
      const total = data?.TotalRecordCount;
      if (typeof total === "number" && startIndex + page.length >= total) break;
    }
    return out;
  }

  /** Forget what it knows of the album and read the tags and NFO files again. */
  async readAgain(itemId: string): Promise<void> {
    await this.request(
      "POST",
      `/Items/${encodeURIComponent(itemId)}/Refresh?Recursive=true&MetadataRefreshMode=FullRefresh&ReplaceAllMetadata=true`,
    );
  }

  async listUsers(): Promise<JellyfinUser[]> {
    const users = await this.request<Array<{
      Id?: string;
      Policy?: { IsAdministrator?: boolean; IsDisabled?: boolean };
    }>>("GET", "/Users") ?? [];
    return users
      .filter((user) => typeof user.Id === "string" && user.Id.length > 0)
      .map((user) => ({
        id: user.Id!,
        isAdmin: user.Policy?.IsAdministrator === true,
        isDisabled: user.Policy?.IsDisabled === true,
      }));
  }

  async listAudioItems(options?: { isCancelled?: () => boolean }): Promise<JellyfinAudioItem[]> {
    const out: JellyfinAudioItem[] = [];
    for (let startIndex = 0; ; startIndex += ITEM_PAGE_SIZE) {
      if (options?.isCancelled?.()) break;
      const params = new URLSearchParams({
        Recursive: "true",
        IncludeItemTypes: "Audio",
        Fields: "Path",
        StartIndex: String(startIndex),
        Limit: String(ITEM_PAGE_SIZE),
      });
      const data = await this.request<{
        Items?: Array<{ Id?: string; Path?: string }>;
        TotalRecordCount?: number;
      }>("GET", `/Items?${params.toString()}`, undefined, LIST_TIMEOUT_MS);
      const page = data?.Items ?? [];
      for (const item of page) {
        if (item.Id && item.Path) out.push({ id: item.Id, path: item.Path });
      }
      if (page.length === 0 || page.length < ITEM_PAGE_SIZE) break;
      const total = data?.TotalRecordCount;
      if (typeof total === "number" && startIndex + page.length >= total) break;
    }
    return out;
  }

  async listPlaylists(): Promise<JellyfinPlaylist[]> {
    const data = await this.request<{
      Items?: Array<{ Id?: string; Name?: string; Overview?: string }>;
    }>("GET", "/Items?Recursive=true&IncludeItemTypes=Playlist&Fields=Overview", undefined, LIST_TIMEOUT_MS);
    return (data?.Items ?? []).flatMap((item) => item.Id ? [{
      id: item.Id,
      name: String(item.Name ?? ""),
      overview: String(item.Overview ?? ""),
    }] : []);
  }

  async getPlaylistItems(playlistId: string, userId?: string): Promise<JellyfinPlaylistItem[]> {
    const query = userId ? `?userId=${encodeURIComponent(userId)}` : "";
    const data = await this.request<{
      Items?: Array<{ Id?: string; PlaylistItemId?: string }>;
    }>("GET", `/Playlists/${encodeURIComponent(playlistId)}/Items${query}`, undefined, LIST_TIMEOUT_MS);
    return (data?.Items ?? []).flatMap((item) => item.Id ? [{
      id: item.Id,
      entryId: String(item.PlaylistItemId ?? item.Id),
    }] : []);
  }

  async createPlaylist(name: string, itemIds: string[], userId?: string): Promise<string> {
    const firstChunk = itemIds.slice(0, PLAYLIST_ID_CHUNK);
    const data = await this.request<{ Id?: string }>("POST", "/Playlists", {
      Name: name,
      Ids: firstChunk,
      ...(userId ? { UserId: userId } : {}),
      MediaType: "Audio",
      IsPublic: true,
    });
    const playlistId = String(data?.Id ?? "").trim();
    if (!playlistId) throw new Error(`Jellyfin did not return an Id for playlist "${name}"`);
    for (let offset = PLAYLIST_ID_CHUNK; offset < itemIds.length; offset += PLAYLIST_ID_CHUNK) {
      await this.addPlaylistItems(playlistId, itemIds.slice(offset, offset + PLAYLIST_ID_CHUNK), userId);
    }
    return playlistId;
  }

  /**
   * Jellyfin rejects POST /Playlists/{id} for API keys (Guid.Empty != OwnerUserId).
   * Read-modify-write via POST /Items/{id} preserves all other item fields.
   */
  async updateItemMetadata(
    itemId: string,
    fields: { Name?: string; Overview?: string },
    userId?: string,
  ): Promise<void> {
    const query = userId ? `?userId=${encodeURIComponent(userId)}` : "";
    const item = await this.request<Record<string, unknown>>("GET", `/Items/${encodeURIComponent(itemId)}${query}`);
    if (!item || typeof item !== "object") {
      throw new Error(`Jellyfin GET /Items/${itemId} returned no item to update`);
    }
    await this.request("POST", `/Items/${encodeURIComponent(itemId)}`, {
      ...item,
      ...(fields.Name !== undefined ? { Name: fields.Name } : {}),
      ...(fields.Overview !== undefined ? { Overview: fields.Overview } : {}),
    });
  }

  async addPlaylistItems(playlistId: string, itemIds: string[], userId?: string): Promise<void> {
    for (let offset = 0; offset < itemIds.length; offset += PLAYLIST_ID_CHUNK) {
      const chunk = itemIds.slice(offset, offset + PLAYLIST_ID_CHUNK);
      const params = new URLSearchParams({ ids: chunk.join(",") });
      if (userId) params.set("userId", userId);
      await this.request("POST", `/Playlists/${encodeURIComponent(playlistId)}/Items?${params.toString()}`);
    }
  }

  async removePlaylistItems(playlistId: string, entryIds: string[]): Promise<void> {
    for (let offset = 0; offset < entryIds.length; offset += PLAYLIST_ID_CHUNK) {
      const chunk = entryIds.slice(offset, offset + PLAYLIST_ID_CHUNK);
      const params = new URLSearchParams({ entryIds: chunk.join(",") });
      await this.request("DELETE", `/Playlists/${encodeURIComponent(playlistId)}/Items?${params.toString()}`);
    }
  }

  async deleteItem(itemId: string): Promise<void> {
    await this.request("DELETE", `/Items/${encodeURIComponent(itemId)}`);
  }
}
