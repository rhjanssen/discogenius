export function formatSourceProviderLabel(sourceProvider?: string | null): string | null {
  const key = String(sourceProvider || "").trim().toLowerCase();
  if (!key) return null;
  if (key === "tidal") return "TIDAL";
  if (key === "apple" || key === "apple_music" || key === "apple-music") return "Apple Music";
  if (key === "amazon" || key === "amazon_music" || key === "amazon-music") return "Amazon Music";
  if (key === "youtube" || key === "youtube_music" || key === "youtube-music") return "YouTube";
  if (key === "deezer") return "Deezer";
  if (key === "spotify") return "Spotify";
  if (key === "soundcloud") return "SoundCloud";
  if (key === "external" || key === "manual") return "External import";
  if (key === "unknown") return "Unknown";
  return sourceProvider?.trim() || null;
}

export function isProviderMarkSupported(sourceProvider?: string | null): boolean {
  const key = String(sourceProvider || "").trim().toLowerCase();
  return key !== "" && key !== "external" && key !== "manual" && key !== "unknown";
}
