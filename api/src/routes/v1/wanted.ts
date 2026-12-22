import { Router } from "express";
import { listMissingEditions } from "../../services/music/missing-editions-service.js";
import { parseListPagination } from "../../utils/activity-query.js";

const router = Router();

router.get("/missing", async (req, res) => {
  try {
    const { limit, offset } = parseListPagination(req.query, { limit: 50 });
    res.json(await listMissingEditions({ limit: Math.min(limit, 200), offset }));
  } catch (error) {
    console.error("[Wanted] Could not list missing editions:", error);
    res.status(500).json({ detail: "The missing albums could not be loaded." });
  }
});

export default router;
