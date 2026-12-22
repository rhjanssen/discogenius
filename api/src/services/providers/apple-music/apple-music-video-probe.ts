/**
 * Probe Apple Music video quality from the public catalog preview HLS master.
 *
 * Catalog only exposes `has4K` (→ UHD). Progressive preview MP4s are always
 * ~480p, so they are useless for badges. The preview HLS master lists
 * RESOLUTION ladders (including trick-play) that track the source max height.
 */
import {
  type AppleMusicApiOptions,
  type FetchLike,
} from "./apple-music-api.js";
import { appleVideoQualityTag } from "./apple-music-quality.js";
import { neutralVideoTagFromHeight, parseM3u8MaxHeight } from "../provider-quality.js";

type ApplePreview = { url?: string; hlsUrl?: string };
type AppleVideoAttrs = {
  has4K?: boolean;
  previews?: ApplePreview[];
};

function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  if (fetchImpl) return fetchImpl;
  if (typeof fetch === "function") {
    return fetch as unknown as FetchLike;
  }
  throw new Error("No fetch implementation available for Apple Music video probe");
}

function previewHlsUrl(attrs: AppleVideoAttrs | null | undefined): string | null {
  const previews = Array.isArray(attrs?.previews) ? attrs!.previews! : [];
  for (const preview of previews) {
    const hls = String(preview?.hlsUrl || "").trim();
    if (hls) return hls;
    const url = String(preview?.url || "").trim();
    if (url.includes(".m3u8")) return url;
  }
  return null;
}

/** Resolve quality from already-fetched catalog attributes (avoids a second GET). */
export async function appleVideoQualityFromAttributes(
  attrs: AppleVideoAttrs | null | undefined,
  options: AppleMusicApiOptions = {},
): Promise<string | null> {
  const hlsUrl = previewHlsUrl(attrs);
  if (hlsUrl) {
    try {
      const doFetch = resolveFetch(options.fetchImpl);
      const masterRes = await doFetch(hlsUrl);
      if (masterRes.ok) {
        // Fixture FetchLike only exposes json(); live Response also has text().
        const text = typeof (masterRes as { text?: () => Promise<string> }).text === "function"
          ? await (masterRes as { text: () => Promise<string> }).text()
          : JSON.stringify(await masterRes.json());
        if (typeof text === "string" && !text.trim().startsWith("{")) {
          const probed = neutralVideoTagFromHeight(parseM3u8MaxHeight(text));
          if (probed) return probed;
        }
      }
    } catch (error) {
      console.warn("[Apple Music] Preview HLS quality probe failed:", error);
    }
  }

  // has4K is catalog marketing; only use it when the preview ladder is missing.
  return appleVideoQualityTag(attrs?.has4K);
}
