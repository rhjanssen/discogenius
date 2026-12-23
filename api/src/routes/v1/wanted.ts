import { Router } from "express";
import { runRead } from "../../services/database/read-workers.js";
import { downloadMissingEdition } from "../../services/music/missing-editions-service.js";
import { parseListPagination } from "../../utils/activity-query.js";

const router = Router();

router.get("/missing", async (req, res) => {
  try {
    const { limit, offset } = parseListPagination(req.query, { limit: 50 });
    res.json(await runRead("missingEditions", {
      limit: Math.min(limit, 200), offset, includeQueued: req.query.includeQueued !== "false",
    }));
  } catch (error) {
    console.error("[Wanted] Could not list missing editions:", error);
    res.status(500).json({ detail: "The missing albums could not be loaded." });
  }
});

router.post("/missing/:id/download", async (req, res) => {
  try {
    if (await downloadMissingEdition(Number(req.params.id))) return res.json({ success: true });
    res.status(409).json({ detail: "This album is no longer available from a connected provider." });
  } catch (error) {
    console.error("[Wanted] Could not queue a missing edition:", error);
    res.status(500).json({ detail: "The download could not be queued." });
  }
});

export default router;
