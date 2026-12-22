import type Database from "better-sqlite3";
import { AcquisitionPlanningService } from "../services/music/acquisition-planning-service.js";
import type { LibraryCurationResult } from "../services/music/library-curation-planner.js";
import { LibraryCurationService } from "../services/music/library-curation-service.js";

/** Decide, store and plan one curation pass, as `CurationService` does around its write gate. */
export function curateLibrary(db: Database.Database, input: {
  libraryId: number;
  providerPriority: string[];
  acquisitionPlannerVersion: number;
  curationVersion: number;
  scope?: { libraryArtistIds: readonly number[] };
}): LibraryCurationResult {
  const curation = new LibraryCurationService(db);
  const pass = curation.decideCuration(input);
  if (!pass) throw new Error("No artist to curate in this library");
  curation.applyCuration(pass);
  for (const planId of curation.unselectedPlanIds(pass)) curation.discardUnselectedPlan(planId);
  const planning = new AcquisitionPlanningService(db);
  for (const editionId of pass.result.selectedEditionIds) {
    planning.compute({
      libraryId: input.libraryId,
      editionId,
      providerPriority: input.providerPriority,
      plannerVersion: input.acquisitionPlannerVersion,
    });
  }
  return pass.result;
}
