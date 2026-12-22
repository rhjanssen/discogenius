import { Router, Request, Response } from "express";
import { authMiddleware } from "../../middleware/auth.js";
import { FILE_HISTORY_EVENTS, type FileHistoryEvent } from "../../contracts/history.js";
import { listFileHistory } from "../../services/commands/history-events.js";
import {
  ACTIVITY_FILTERS,
  getActivityEventsPage,
  getActivityPage,
} from "../../services/commands/command-history.js";
import type { ActivityListResponseContract } from "../../contracts/status.js";
import {
  getCommandTypesForQueueCategory,
  type CommandQueueCategory,
} from "../../services/commands/command-registry.js";
import { parseActivityFilters, parseListPagination } from "../../utils/activity-query.js";

const router = Router();
router.use(authMiddleware);

router.get("/files", (req: Request, res: Response) => {
  const requested = String(req.query.events ?? "").split(",").filter(Boolean);
  const unknown = requested.find((event) => !FILE_HISTORY_EVENTS.includes(event as FileHistoryEvent));
  if (unknown) {
    return res.status(400).json({ detail: `events must be one or more of: ${FILE_HISTORY_EVENTS.join(", ")}` });
  }
  try {
    const { limit, offset } = parseListPagination(req.query as Record<string, unknown>);
    return res.json(listFileHistory({ events: requested as FileHistoryEvent[], limit: Math.min(limit, 200), offset }));
  } catch (error) {
    console.error("[History] Could not list file history:", error);
    return res.status(500).json({ detail: "The file history could not be loaded." });
  }
});

// --- TASK ACTIVITY ENDPOINTS (replaces /api/activity) ---
const defaultActivityStatuses: readonly (typeof ACTIVITY_FILTERS.statuses)[number][] = ["completed", "failed", "cancelled"];
const defaultActivityCategories: readonly CommandQueueCategory[] = ["downloads", "scans", "other"];

function normalizeStatusFilterValue(status: string): string {
  return status === "running" ? "started" : status;
}

router.get("/activity", (req: Request, res: Response) => {
  try {
    const { limit, offset } = parseListPagination(req.query as Record<string, unknown>);

    const filtersResult = parseActivityFilters({
      query: req.query as Record<string, unknown>,
      defaultStatuses: defaultActivityStatuses,
      defaultCategories: defaultActivityCategories,
      allowedStatuses: ACTIVITY_FILTERS.statuses,
      allowedCategories: ACTIVITY_FILTERS.categories,
      unsupportedLabel: "activity",
      normalizeStatus: normalizeStatusFilterValue,
      getSupportedTypes: (categories) => categories.flatMap((category) => getCommandTypesForQueueCategory(category)),
    });

    if ("error" in filtersResult) {
      return res.status(400).json(filtersResult.error);
    }

    const { statuses, categories, types } = filtersResult.value;

    const page = getActivityPage({
      limit,
      offset,
      statuses: statuses as Array<(typeof ACTIVITY_FILTERS.statuses)[number]>,
      categories,
      types,
    });

    const payload: ActivityListResponseContract = {
      items: page.items,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      hasMore: page.hasMore,
    };

    res.json(payload);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/events", (req: Request, res: Response) => {
  try {
    const { limit, offset } = parseListPagination(req.query as Record<string, unknown>);
    const page = getActivityEventsPage({ limit, offset });

    return res.json(page);
  } catch (error: any) {
    return res.status(500).json({ detail: error.message });
  }
});

export default router;
