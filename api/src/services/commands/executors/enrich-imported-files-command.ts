import type { CommandHandlerContext } from "../handlers/handler-context.js";
import type { CommandModelOf } from "../command-model.js";
import type { IExecuteCommand } from "./i-execute-command.js";
import { enrichImportedFiles } from "../../mediafiles/downloaded-tracks-import-service.js";

export class EnrichImportedFilesCommand implements IExecuteCommand<"EnrichImportedFiles"> {
    async execute(job: CommandModelOf<"EnrichImportedFiles">, _ctx: CommandHandlerContext): Promise<void> {
        await enrichImportedFiles(job.payload);
    }
}
