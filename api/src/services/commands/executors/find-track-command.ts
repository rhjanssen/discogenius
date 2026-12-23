import type { CommandHandlerContext } from "../handlers/handler-context.js";
import type { IExecuteCommand } from "./i-execute-command.js";
import { handleFindTrack } from "../handlers/refresh-handlers.js";

export class FindTrackCommand implements IExecuteCommand<any> {
    async execute(job: any, ctx: CommandHandlerContext): Promise<void> {
        await handleFindTrack(job, ctx);
    }
}
