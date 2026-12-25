import { createContext, useContext } from "react";
import type { AccentColor } from "@/theme/theme";

export type ThemeMode = "light" | "dark" | "system";

/** When the app takes the colours of artwork: never, on the page that shows it, or also of what is playing. */
export const artworkColorChoices = ["both", "page", "playing", "off"] as const;
export type ArtworkColors = typeof artworkColorChoices[number];

export const seekBarShapes = ["bars", "curve"] as const;
export type SeekBarShape = typeof seekBarShapes[number];

export type ThemeProviderState = {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  isDarkMode: boolean;
  accentColor: AccentColor;
  setAccentColor: (color: AccentColor) => void;
  artworkColors: ArtworkColors;
  setArtworkColors: (value: ArtworkColors) => void;
  /** How the player draws the loudness of a song. */
  seekBarShape: SeekBarShape;
  setSeekBarShape: (value: SeekBarShape) => void;
  /** Dynamic brand accent color (hex). When set, overrides the chosen accent. */
  brandKeyColor: string | null;
  /** Set a dynamic brand color for the current page. Pass null to revert to default. */
  setBrandKeyColor: (color: string | null) => void;
};

export const ThemeProviderContext = createContext<ThemeProviderState | undefined>(undefined);

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);

  if (context === undefined) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }

  return context;
};
