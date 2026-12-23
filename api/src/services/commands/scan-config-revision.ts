import { createHash } from "node:crypto";
import { getConfigSection } from "../config/config.js";

export function scanConfigRevision(): string {
    const { include_spatial, include_videos } = getConfigSection("filtering");
    return createHash("sha256").update(JSON.stringify({
        path: getConfigSection("path"), metadata: getConfigSection("metadata"), include_spatial, include_videos,
    })).digest("hex");
}
