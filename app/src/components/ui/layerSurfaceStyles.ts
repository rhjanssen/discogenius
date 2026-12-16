import { shorthands, tokens } from "@fluentui/react-components";
import { layerTokens } from "@/theme/theme";

/**
 * WinUI content layer over the UltraBlur base: one translucent fill, a 1 px
 * card stroke and no shadow. `index.css` makes the token opaque when the
 * user asks for less transparency or forced colours are on.
 */
export const layerSurfaceStyles = {
  backgroundColor: layerTokens.colorLayerFill,
  ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  ...shorthands.borderRadius(tokens.borderRadiusXLarge),
} as const;
