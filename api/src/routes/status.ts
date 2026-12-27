import { Router } from "express";
import { streamingProviderManager } from "../services/providers/index.js";
import { runRead } from "../services/database/read-workers.js";
import type { StatusOverviewContract, TaskQueueStatContract } from "../contracts/status.js";

const router = Router();

router.get("/", async (_req, res) => {
    try {
        const snapshot = await runRead("statusOverview");

        const payload: StatusOverviewContract = {
            taskQueueStats: snapshot.taskQueueStats as TaskQueueStatContract[],
            activity: snapshot.activity,
            commandStats: snapshot.commandStats,
            runningCommands: snapshot.runningCommands,
            rateLimitMetrics: streamingProviderManager.getDefaultStreamingProvider().getRateLimitMetrics?.(),
        };
        res.json(payload);
    } catch (error: any) {
        res.status(500).json({ detail: error.message });
    }
});

export default router;
