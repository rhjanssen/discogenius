export interface PlexSection {
  key: string;
  title: string;
  type: string;
  locations: string[];
}

export interface PlexLibraryItem {
  ratingKey: string;
  title: string;
  guid: string;
  guids: string[];
}

export interface PlexTrack {
  ratingKey: string;
  albumKey: string;
  artistKey: string;
  files: string[];
}

export interface PlexPlaylist {
  ratingKey: string;
  title: string;
  summary: string;
  smart: boolean;
}

const REQUEST_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 120_000;
const CONTAINER_PAGE = 2_000;
const PLAYLIST_URI_CHUNK = 100;

export function extractMusicBrainzIdFromPlexGuids(guid: string | undefined, guids: string[]): string | null {
  const candidates = [guid, ...guids].filter((v): v is string => typeof v === "string" && v.length > 0);
  for (const raw of candidates) {
    const mbidMatch = /(?:mbid:\/\/|musicbrainz:\/\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(raw);
    if (mbidMatch) return mbidMatch[1].toLowerCase();
  }
  return null;
}

export function isLocalPlexGuid(guid: string | undefined): boolean {
  return !guid || guid.startsWith("local://");
}

function normalizeLocations(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string") {
      out.push((entry as { path: string }).path);
    }
  }
  return out;
}

function normalizeGuids(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
      out.push((entry as { id: string }).id);
    }
  }
  return out;
}

export class PlexClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.token = token.trim();
  }

  private async request<T = unknown>(
    method: "GET" | "PUT" | "POST" | "DELETE",
    endpointPath: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T | null> {
    if (!this.baseUrl || !this.token) {
      throw new Error("Plex URL and token are required");
    }
    const url = `${this.baseUrl}${endpointPath}`;
    const response = await fetch(url, {
      method,
      headers: {
        "X-Plex-Token": this.token,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Plex ${method} ${endpointPath} failed with HTTP ${response.status}`);
    }
    const text = await response.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  async getSections(): Promise<PlexSection[]> {
    const data = await this.request<{
      MediaContainer?: {
        Directory?: Array<{
          key?: string | number;
          title?: string;
          type?: string;
          Location?: Array<{ path?: string }>;
        }>;
      };
    }>("GET", "/library/sections");
    const dirs = data?.MediaContainer?.Directory ?? [];
    return dirs
      .filter((d) => d.key != null)
      .map((d) => ({
        key: String(d.key),
        title: String(d.title ?? d.key),
        type: String(d.type ?? ""),
        locations: normalizeLocations(d.Location),
      }));
  }

  /** Targeted folder scan (never triggers a full library scan unless folderPath is empty). */
  async scanFolder(sectionId: string, folderPath: string): Promise<void> {
    const encodedSection = encodeURIComponent(sectionId);
    const encodedPath = encodeURIComponent(folderPath);
    await this.request("GET", `/library/sections/${encodedSection}/refresh?path=${encodedPath}`);
  }

  async listArtists(sectionId: string, options?: { isCancelled?: () => boolean }): Promise<PlexLibraryItem[]> {
    return this.listByType(sectionId, 8, undefined, options);
  }

  async findArtistsByTitle(sectionId: string, title: string): Promise<PlexLibraryItem[]> {
    const trimmed = title.trim();
    if (!trimmed) return [];
    return this.listByType(sectionId, 8, trimmed);
  }

  async listAlbums(sectionId: string, options?: { isCancelled?: () => boolean }): Promise<PlexLibraryItem[]> {
    return this.listByType(sectionId, 9, undefined, options);
  }

  private async listByType(
    sectionId: string,
    type: 8 | 9,
    title?: string,
    options?: { isCancelled?: () => boolean },
  ): Promise<PlexLibraryItem[]> {
    const encodedSection = encodeURIComponent(sectionId);
    const out: PlexLibraryItem[] = [];
    for (let start = 0; ; start += CONTAINER_PAGE) {
      if (options?.isCancelled?.()) break;
      const params = new URLSearchParams({
        type: String(type),
        includeGuids: "1",
        "X-Plex-Container-Start": String(start),
        "X-Plex-Container-Size": String(CONTAINER_PAGE),
      });
      if (title) params.set("title", title);
      const data = await this.request<{
        MediaContainer?: {
          totalSize?: number;
          Metadata?: Array<{
            ratingKey?: string | number;
            title?: string;
            guid?: string;
            Guid?: Array<{ id?: string }>;
          }>;
        };
      }>("GET", `/library/sections/${encodedSection}/all?${params.toString()}`, LIST_TIMEOUT_MS);

      const metadata = data?.MediaContainer?.Metadata ?? [];
      for (const item of metadata) {
        if (item.ratingKey == null) continue;
        out.push({
          ratingKey: String(item.ratingKey),
          title: String(item.title ?? ""),
          guid: String(item.guid ?? ""),
          guids: normalizeGuids(item.Guid),
        });
      }
      if (metadata.length === 0 || metadata.length < CONTAINER_PAGE) break;
      const totalSize = data?.MediaContainer?.totalSize;
      if (typeof totalSize === "number" && start + metadata.length >= totalSize) break;
    }
    return out;
  }

  /** Every track with the files behind it, page by page: a library can have hundreds of thousands. */
  async *tracks(sectionId: string): AsyncGenerator<PlexTrack> {
    for (let start = 0; ; start += CONTAINER_PAGE) {
      const data = await this.request<{
        MediaContainer?: {
          Metadata?: Array<{
            ratingKey?: string | number;
            parentRatingKey?: string | number;
            grandparentRatingKey?: string | number;
            Media?: Array<{ Part?: Array<{ file?: string }> }>;
          }>;
        };
      }>(
        "GET",
        `/library/sections/${encodeURIComponent(sectionId)}/all?type=10&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${CONTAINER_PAGE}`,
        LIST_TIMEOUT_MS,
      );
      const page = data?.MediaContainer?.Metadata ?? [];
      for (const track of page) {
        if (track.parentRatingKey == null || track.grandparentRatingKey == null) continue;
        yield {
          ratingKey: track.ratingKey == null ? "" : String(track.ratingKey),
          albumKey: String(track.parentRatingKey),
          artistKey: String(track.grandparentRatingKey),
          files: (track.Media ?? []).flatMap((media) => media.Part ?? []).flatMap((part) => part.file ?? []),
        };
      }
      if (page.length < CONTAINER_PAGE) return;
    }
  }

  async mergeItems(sectionId: string, targetRatingKey: string, sourceRatingKeys: string[]): Promise<void> {
    if (sourceRatingKeys.length === 0) return;
    const encodedSection = encodeURIComponent(sectionId);
    const ids = [targetRatingKey, ...sourceRatingKeys].map((id) => encodeURIComponent(id)).join(",");
    await this.request("PUT", `/library/sections/${encodedSection}/merge?ids=${ids}`);
  }

  /** The ID of an album is that of the release, not of the release group (support.plex.tv, "Correcting your music content matches"). */
  async fixMatch(ratingKey: string, mbid: string, name?: string): Promise<void> {
    const encodedKey = encodeURIComponent(ratingKey);
    const params = new URLSearchParams({ guid: `mbid://${mbid}` });
    if (name) params.set("name", name);
    await this.request("PUT", `/library/metadata/${encodedKey}/match?${params.toString()}`);
  }

  async refreshItem(ratingKey: string): Promise<void> {
    const encodedKey = encodeURIComponent(ratingKey);
    await this.request("PUT", `/library/metadata/${encodedKey}/refresh`);
  }

  async getMachineIdentifier(): Promise<string> {
    const data = await this.request<{ MediaContainer?: { machineIdentifier?: string } }>("GET", "/identity");
    const id = String(data?.MediaContainer?.machineIdentifier ?? "").trim();
    if (!id) throw new Error("Plex /identity did not return machineIdentifier");
    return id;
  }

  async listPlaylists(): Promise<PlexPlaylist[]> {
    const data = await this.request<{
      MediaContainer?: {
        Metadata?: Array<{
          ratingKey?: string | number;
          title?: string;
          summary?: string;
          smart?: boolean | number;
        }>;
      };
    }>("GET", "/playlists?playlistType=audio");
    return (data?.MediaContainer?.Metadata ?? [])
      .filter((item) => item.ratingKey != null)
      .map((item) => ({
        ratingKey: String(item.ratingKey),
        title: String(item.title ?? ""),
        summary: String(item.summary ?? ""),
        smart: item.smart === true || item.smart === 1,
      }));
  }

  async getPlaylistItems(playlistKey: string): Promise<string[]> {
    const data = await this.request<{
      MediaContainer?: {
        Metadata?: Array<{ ratingKey?: string | number }>;
      };
    }>("GET", `/playlists/${encodeURIComponent(playlistKey)}/items`, LIST_TIMEOUT_MS);
    return (data?.MediaContainer?.Metadata ?? [])
      .filter((item) => item.ratingKey != null)
      .map((item) => String(item.ratingKey));
  }

  private buildItemUri(machineIdentifier: string, ratingKeys: string[]): string {
    return `server://${machineIdentifier}/com.plexapp.plugins.library/library/metadata/${ratingKeys.join(",")}`;
  }

  async createPlaylist(title: string, machineIdentifier: string, ratingKeys: string[]): Promise<string> {
    if (ratingKeys.length === 0) throw new Error("Cannot create an empty Plex playlist");
    const firstChunk = ratingKeys.slice(0, PLAYLIST_URI_CHUNK);
    const params = new URLSearchParams({
      type: "audio",
      title,
      smart: "0",
      uri: this.buildItemUri(machineIdentifier, firstChunk),
    });
    const data = await this.request<{
      MediaContainer?: { Metadata?: Array<{ ratingKey?: string | number }> };
    }>("POST", `/playlists?${params.toString()}`);
    const createdKey = data?.MediaContainer?.Metadata?.[0]?.ratingKey;
    if (createdKey == null) throw new Error(`Plex did not return a ratingKey for playlist "${title}"`);
    const playlistKey = String(createdKey);
    for (let offset = PLAYLIST_URI_CHUNK; offset < ratingKeys.length; offset += PLAYLIST_URI_CHUNK) {
      await this.addPlaylistItems(playlistKey, machineIdentifier, ratingKeys.slice(offset, offset + PLAYLIST_URI_CHUNK));
    }
    return playlistKey;
  }

  async addPlaylistItems(playlistKey: string, machineIdentifier: string, ratingKeys: string[]): Promise<void> {
    if (ratingKeys.length === 0) return;
    const params = new URLSearchParams({ uri: this.buildItemUri(machineIdentifier, ratingKeys) });
    await this.request("PUT", `/playlists/${encodeURIComponent(playlistKey)}/items?${params.toString()}`);
  }

  async replacePlaylistItems(playlistKey: string, machineIdentifier: string, ratingKeys: string[]): Promise<void> {
    await this.request("DELETE", `/playlists/${encodeURIComponent(playlistKey)}/items`);
    for (let offset = 0; offset < ratingKeys.length; offset += PLAYLIST_URI_CHUNK) {
      await this.addPlaylistItems(playlistKey, machineIdentifier, ratingKeys.slice(offset, offset + PLAYLIST_URI_CHUNK));
    }
  }

  async updatePlaylistMetadata(playlistKey: string, fields: { title?: string; summary?: string }): Promise<void> {
    const params = new URLSearchParams();
    if (fields.title !== undefined) params.set("title", fields.title);
    if (fields.summary !== undefined) params.set("summary", fields.summary);
    if (params.size === 0) return;
    await this.request("PUT", `/playlists/${encodeURIComponent(playlistKey)}?${params.toString()}`);
  }

  async deletePlaylist(playlistKey: string): Promise<void> {
    await this.request("DELETE", `/playlists/${encodeURIComponent(playlistKey)}`);
  }
}
