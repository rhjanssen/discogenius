/** Four corner colours and an accent, all from one artwork. */
export interface UltraBlurColors {
  topLeft: string;
  topRight: string;
  bottomLeft: string;
  bottomRight: string;
  /** Its most telling colour, which may be a small detail; null for a picture without colour. */
  accent: string | null;
}
