import { CommandWorkerPool } from "../commands/worker/command-worker-pool.js";
import { AlbumCommandService } from "../music/album-command-service.js";
import { deleteArtistFromLibrary } from "../music/artist-delete-service.js";
import {
  deleteArtistLibraryFiles,
  deleteLibraryFilesByIds,
  deleteReleaseGroupLibraryFiles,
  deleteTrackLibraryFiles,
  deleteVideoLibraryFiles,
} from "./library-file-delete-service.js";

/** What a page can ask for that deletes files. */
export const PAGE_DELETIONS = {
  album: deleteReleaseGroupLibraryFiles,
  artistFiles: deleteArtistLibraryFiles,
  artist: deleteArtistFromLibrary,
  track: deleteTrackLibraryFiles,
  video: deleteVideoLibraryFiles,
  files: deleteLibraryFilesByIds,
  /** An album that is no longer monitored loses its files at once. */
  updateAlbum: (...args: Parameters<typeof AlbumCommandService.updateAlbum>) => AlbumCommandService.updateAlbum(...args),
};
type PageDeletions = typeof PAGE_DELETIONS;
export type PageDeletionName = keyof PageDeletions;

/**
 * Deleting a file reads and writes about 40 database blocks. On a busy hard
 * disk that stopped every page for up to 13 seconds, so the running app does
 * it on a thread of its own.
 */
export async function runPageDeletion<Name extends PageDeletionName>(
  name: Name,
  ...args: Parameters<PageDeletions[Name]>
): Promise<Awaited<ReturnType<PageDeletions[Name]>>> {
  const deletion = CommandWorkerPool.isActive()
    ? CommandWorkerPool.runPageDeletion(name, args)
    : (PAGE_DELETIONS[name] as (...values: unknown[]) => Promise<unknown>)(...args);
  return await deletion as Awaited<ReturnType<PageDeletions[Name]>>;
}
