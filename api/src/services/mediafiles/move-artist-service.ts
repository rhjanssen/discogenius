import fs from "fs";
import path from "path";
import { randomUUID } from "node:crypto";
import { RequestValidationError } from "../../utils/request-validation.js";
import { artistPathRelation, findArtistPathConflict, normalizeArtistFolderInput, storedArtistFolder } from "../music/artist-paths.js";
import { ArtistPathBuilder } from "../music/artist-path-builder.js";
import {
  loadArtistMetadataIdentity,
  stampArtistLibraryPath,
} from "../music/managed-artists.js";
import { Config } from "../config/config.js";
import { LibraryFilesService, removeEmptyParents, type RenameStatusSummary } from "./library-files.js";
import {CommandNames} from "../commands/command-names.js";
import {CommandQueueManager} from "../commands/command-queue-manager.js";
import { RenameTrackFileService } from "./rename-track-file-service.js";
import { pathsDifferOnlyByCase, renameToCanonicalCase, sameDirectoryEntry } from "./path-utils.js";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";

type ArtistPathRow = {
  id: number;
  name: string | null;
  mbid: string | null;
  path: string | null;
};

export interface MoveArtistOptions {
  artistId: string;
  path?: string;
  applyNamingTemplate?: boolean;
  moveFiles?: boolean;
}

export interface MoveArtistResult {
  artistId: string;
  artistName: string;
  oldPath: string | null;
  path: string;
  changed: boolean;
  moveFilesQueued: boolean;
  commandId: number | null;
  renameStatus: RenameStatusSummary;
}

export interface ExecuteMoveArtistJobResult {
  artistId: string;
  sourcePath: string;
  destinationPath: string;
  movedRoots: number;
  updatedFiles: number;
  cleanedDirectories: number;
}

function loadArtistPathRow(artistId: string): ArtistPathRow | null {
  const identity = loadArtistMetadataIdentity(artistId);
  if (!identity) return null;
  return {
    id: identity.id,
    name: identity.name ?? null,
    mbid: identity.mbid ?? null,
    path: identity.path ?? null,
  };
}

function resolveRequestedArtistPath(artist: ArtistPathRow, options: MoveArtistOptions): string {
  const applyNamingTemplate = options.applyNamingTemplate === true;
  const hasExplicitPath = typeof options.path === "string" && options.path.trim().length > 0;

  if (!applyNamingTemplate && !hasExplicitPath) {
    throw new RequestValidationError("Either path or applyNamingTemplate must be provided");
  }

  if (applyNamingTemplate && hasExplicitPath) {
    throw new RequestValidationError("path and applyNamingTemplate cannot be combined");
  }

  if (applyNamingTemplate) {
    return ArtistPathBuilder.buildPath({
      id: artist.id,
      name: artist.name,
      mbid: artist.mbid,
      path: artist.path,
    }, false);
  }

  try {
    return normalizeArtistFolderInput(String(options.path || ""));
  } catch (error) {
    throw new RequestValidationError(error instanceof Error ? error.message : String(error));
  }
}

function isCaseOnlySameDirectory(sourcePath: string, destinationPath: string): boolean {
  return pathsDifferOnlyByCase(sourcePath, destinationPath)
    && sameDirectoryEntry(sourcePath, destinationPath);
}

function moveDirectoryCrossDevice(sourcePath: string, destinationPath: string): void {
  if (isCaseOnlySameDirectory(sourcePath, destinationPath)) {
    renameToCanonicalCase(sourcePath, destinationPath);
    return;
  }

  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });

  try {
    fs.renameSync(sourcePath, destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EXDEV" || sameDirectoryEntry(sourcePath, destinationPath)) {
      throw error;
    }
    const stagingPath = path.join(path.dirname(destinationPath), `.discogenius-move-${randomUUID()}`);
    try {
      fs.cpSync(sourcePath, stagingPath, { recursive: true, force: true, errorOnExist: true });
      fs.renameSync(stagingPath, destinationPath);
    } catch (copyError) {
      fs.rmSync(stagingPath, { recursive: true, force: true });
      throw copyError;
    }
    fs.rmSync(sourcePath, { recursive: true, force: true });
  }
}

function getLibraryRoots() {
  const roots = [
    { key: "music", path: Config.getMusicPath() },
    { key: "videos", path: Config.getVideoPath() },
  ];

  const spatialPath = Config.getSpatialPath();
  if (spatialPath) {
    roots.push({ key: "spatial", path: spatialPath });
  }

  return roots;
}

export class MoveArtistService {
  static moveArtist(options: MoveArtistOptions): MoveArtistResult | null {
    const artist = loadArtistPathRow(options.artistId);
    if (!artist) {
      return null;
    }

    const nextPath = resolveRequestedArtistPath(artist, options);
    const conflict = findArtistPathConflict(nextPath, artist.id);
    if (conflict) {
      const relationLabel = conflict.relation === "same"
        ? "already assigned to"
        : conflict.relation === "parent"
          ? "would become a parent of"
          : "would become nested under";
      throw new RequestValidationError(
        `Artist path '${nextPath}' ${relationLabel} artist '${conflict.artistName}' (${conflict.path})`,
      );
    }

    const currentPath = String(artist.path || "").trim() || null;
    const changed = currentPath !== nextPath;

    if (currentPath && ["parent", "child"].includes(artistPathRelation(nextPath, currentPath) ?? "")) {
      throw new RequestValidationError(
        `Artist path '${nextPath}' can't be inside or around the current folder '${currentPath}'`,
      );
    }

    if (changed) {
      stampArtistLibraryPath(artist.id, nextPath, true);
    }

    const renameStatus = RenameTrackFileService.getRenameStatus({ artistId: options.artistId }, 10);

    let commandId: number | null = null;
    const shouldQueueMove = options.moveFiles === true && changed && Boolean(currentPath) && renameStatus.renameNeeded > 0;
    if (shouldQueueMove) {
      const queuedJobId = CommandQueueManager.push(
        CommandNames.MoveArtist,
        {
          artistId: options.artistId,
          sourcePath: currentPath,
          destinationPath: nextPath,
          moveFiles: true,
        },
        options.artistId,
        1,
        1,
      );
      commandId = queuedJobId > 0 ? queuedJobId : null;
    }

    return {
      artistId: String(artist.id),
      artistName: String(artist.name || "Unknown Artist"),
      oldPath: currentPath,
      path: nextPath,
      changed,
      moveFilesQueued: shouldQueueMove && commandId !== null,
      commandId,
      renameStatus,
    };
  }

  static executeMoveArtistJob(options: {
    artistId: string;
    sourcePath?: string | null;
    destinationPath: string;
  }): ExecuteMoveArtistJobResult {
    const artist = loadArtistPathRow(options.artistId);
    if (!artist) {
      throw new Error(`Artist ${options.artistId} not found`);
    }

    const sourcePath = storedArtistFolder(String(options.sourcePath || ""));
    const destinationPath = storedArtistFolder(options.destinationPath);

    if (sourcePath === destinationPath) {
      return {
        artistId: String(artist.id),
        sourcePath,
        destinationPath,
        movedRoots: 0,
        updatedFiles: 0,
        cleanedDirectories: 0,
      };
    }

    const movedRoots: Array<{ sourceDir: string; destinationDir: string; rootPath: string }> = [];
    let cleanedDirectories = 0;

    try {
      for (const libraryRoot of getLibraryRoots()) {
        const sourceDir = path.join(libraryRoot.path, sourcePath);
        const destinationDir = path.join(libraryRoot.path, destinationPath);

        if (!fs.existsSync(sourceDir)) {
          continue;
        }

        if (fs.existsSync(destinationDir) && !isCaseOnlySameDirectory(sourceDir, destinationDir)) {
          const existingEntries = fs.readdirSync(destinationDir);
          if (existingEntries.length > 0) {
            throw new Error(`Destination artist folder already exists in ${libraryRoot.key}: ${destinationDir}`);
          }

          fs.rmdirSync(destinationDir);
        }
      }

      for (const libraryRoot of getLibraryRoots()) {
        const sourceDir = path.join(libraryRoot.path, sourcePath);
        const destinationDir = path.join(libraryRoot.path, destinationPath);

        if (!fs.existsSync(sourceDir)) {
          continue;
        }

        moveDirectoryCrossDevice(sourceDir, destinationDir);
        libraryFoldersChanged(sourceDir, destinationDir);
        movedRoots.push({ sourceDir, destinationDir, rootPath: libraryRoot.path });

        const cleanupStart = path.dirname(sourceDir);
        cleanedDirectories += removeEmptyParents(cleanupStart, libraryRoot.path);
      }

      const rebased = LibraryFilesService.rebaseArtistPathsAfterMove({
        artistId: String(artist.id),
        sourcePath,
        destinationPath,
      });

      return {
        artistId: String(artist.id),
        sourcePath,
        destinationPath,
        movedRoots: movedRoots.length,
        updatedFiles: rebased.updated,
        cleanedDirectories,
      };
    } catch (error) {
      for (const movedRoot of movedRoots.reverse()) {
        try {
          if (fs.existsSync(movedRoot.destinationDir)) {
            moveDirectoryCrossDevice(movedRoot.destinationDir, movedRoot.sourceDir);
          }
        } catch (rollbackError) {
          console.error("[MoveArtist] Failed to roll back moved artist folder:", rollbackError);
        }
      }

      stampArtistLibraryPath(artist.id, sourcePath, true);

      throw error;
    }
  }
}
