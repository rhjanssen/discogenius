import { Router } from "express";
import { getFollowedReleases, getPopularMusic, getSimilarArtists } from "../../services/music/discover-service.js";

const router = Router();

router.get("/followed", (_req, res) => {
  try {
    res.json(getFollowedReleases());
  } catch (error) {
    console.error("[Discover] Could not list releases of followed artists:", error);
    res.status(500).json({ detail: "New releases could not be loaded." });
  }
});

router.get("/popular", async (_req, res) => {
  try {
    res.json(await getPopularMusic());
  } catch (error) {
    console.error("[Discover] Could not list popular music:", error);
    res.status(500).json({ detail: "Popular music could not be loaded." });
  }
});

router.get("/similar-artists", async (_req, res) => {
  try {
    res.json(await getSimilarArtists());
  } catch (error) {
    console.error("[Discover] Could not list similar artists:", error);
    res.status(500).json({ detail: "Similar artists could not be loaded." });
  }
});

export default router;
