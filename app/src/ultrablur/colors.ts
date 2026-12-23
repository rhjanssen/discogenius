/** Corner colours: k-means-extracted from one artwork, or the resting palette. */
export interface UltraBlurColors {
  topLeft: string;
  topRight: string;
  bottomLeft: string;
  bottomRight: string;
}

/** What every page without artwork of its own rests on: the logo's colours, cool where text is densest. */
export const restingUltraBlurColors: UltraBlurColors = {
  topLeft: "#5B35A8",
  topRight: "#2353CA",
  bottomLeft: "#1F6F8F",
  bottomRight: "#A8502E",
};
