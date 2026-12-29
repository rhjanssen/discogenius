import { tokens } from "@fluentui/react-components";
import { getDiscogeniusAccentCssVariable } from "@/theme/theme";

export function formatArtistLastScanned(date: string | null): string | null {
  if (!date) return null;
  const parsed = new Date(date);
  const elapsed = Date.now() - parsed.getTime();
  const days = Math.floor(elapsed / (1000 * 60 * 60 * 24));
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days}d ago`;
  return parsed.toLocaleDateString();
}

type ArtistState = {
  is_monitored?: boolean;
  status?: string | null;
  monitored_track_count?: number;
  track_file_count?: number;
};

/** The states Lidarr and Sonarr show: green is finished, teal is up to date, coral misses music, amber misses music nobody fetches. */
export function artistCompletion(artist: ArtistState): {
  value: number;
  total: number;
  color: string;
  label: string;
} | null {
  const total = Number(artist.monitored_track_count ?? 0);
  if (total === 0) return null;
  const value = Math.min(total, Number(artist.track_file_count ?? 0));
  const ended = artist.status === "ended";
  const color = value === total
    ? (ended ? tokens.colorPaletteGreenBackground3 : `var(${getDiscogeniusAccentCssVariable("videos")})`)
    : (artist.is_monitored ? tokens.colorPaletteRedBackground3 : tokens.colorPaletteDarkOrangeBackground3);
  const state = [ended ? "Ended" : "Active", artist.is_monitored ? "monitored" : "not monitored"].join(", ");
  return { value, total, color, label: `${state}, ${value} of ${total} tracks downloaded` };
}
