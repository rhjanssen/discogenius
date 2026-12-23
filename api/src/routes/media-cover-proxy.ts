import { Router } from "express";

import { CONTENT_TYPES_BY_EXTENSION, fetchArtworkWithFallbacks } from "../services/metadata/media-cover-image.js";
import { openMediaCoverProxyToken } from "../services/metadata/media-cover-service.js";

const router = Router();

router.get("/:token/:filename", async (req, res) => {
  const url = openMediaCoverProxyToken(req.params.token);
  if (!url) {
    return res.status(404).end();
  }

  const artwork = await fetchArtworkWithFallbacks(url);
  if (!artwork) {
    return res.status(502).end();
  }
  res.setHeader("Content-Type", CONTENT_TYPES_BY_EXTENSION[artwork.extension]);
  res.setHeader("Cache-Control", "public, max-age=86400");
  return res.send(artwork.bytes);
});

export default router;
