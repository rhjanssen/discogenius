import { createContext, useContext } from "react";
import type { ThemeColor } from "@/theme/theme";
import type { UltraBlurColors } from "@/ultrablur/colors";

export type ThemeMode = "light" | "dark" | "system";

export type ThemeProviderState = {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  isDarkMode: boolean;
  themeColor: ThemeColor;
  setThemeColor: (color: ThemeColor) => void;
  /** What UltraBlur shows on a page without artwork of its own. */
  restingColors: UltraBlurColors;
  /** Dynamic brand accent color (hex). When set, overrides the chosen theme colour. */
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
