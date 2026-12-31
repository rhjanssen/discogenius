import { readMissingEditions, selectMissingEditions } from "../services/music/missing-editions-service.js";
import { AlbumQueryService, type AlbumListQuery } from "../services/music/album-query-service.js";
import { readTracks, selectTrackPage, type ListTracksQuery } from "../services/music/track-query-service.js";

/** A page of the track list as the API answers it, without the read workers. */
export function listTracks(input: ListTracksQuery) {
  const { ids, hasMore } = selectTrackPage(input);
  return { items: readTracks(ids), limit: input.limit, offset: input.offset, hasMore };
}

/** A page of the album list as the API answers it, without the read workers. */
export function listAlbums(input: AlbumListQuery) {
  const { ids, hasMore } = AlbumQueryService.selectAlbumPage(input);
  return { items: AlbumQueryService.readAlbums(ids, input.libraryFilter), limit: input.limit, offset: input.offset, hasMore };
}

export function listMissingEditions(options: Parameters<typeof selectMissingEditions>[0]) {
  const { ids, ...page } = selectMissingEditions(options);
  return { items: readMissingEditions(ids), ...page };
}
