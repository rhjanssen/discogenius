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

interface Completion {
  value: number;
  total: number;
  color: string;
  label: string;
}

/** The songs of an album you have, also when it is not monitored. */
export function albumCompletion(album: { is_monitored?: boolean; track_count?: number; track_file_count?: number }): Completion | null {
  const total = Number(album.track_count ?? 0);
  const value = Math.min(total, Number(album.track_file_count ?? 0));
  if (total === 0 || (value === 0 && !album.is_monitored)) return null;
  return { value, total, color: completionColor(value === total, true, album.is_monitored), label: `${value} of ${total} tracks downloaded` };
}

/** The states Lidarr and Sonarr show: green is finished, teal is up to date, coral misses music, amber misses music nobody fetches. */
const completionColor = (complete: boolean, finished: boolean, monitored?: boolean): string => {
  if (!complete) return monitored ? tokens.colorPaletteRedBackground3 : tokens.colorPaletteDarkOrangeBackground3;
  return finished ? tokens.colorPaletteGreenBackground3 : `var(${getDiscogeniusAccentCssVariable("videos")})`;
};

export function artistCompletion(artist: ArtistState): Completion | null {
  const total = Number(artist.monitored_track_count ?? 0);
  if (total === 0) return null;
  const value = Math.min(total, Number(artist.track_file_count ?? 0));
  const ended = artist.status === "ended";
  const color = completionColor(value === total, ended, artist.is_monitored);
  const state = [ended ? "Ended" : "Active", artist.is_monitored ? "monitored" : "not monitored"].join(", ");
  return { value, total, color, label: `${state}, ${value} of ${total} tracks downloaded` };
}
