import { makeStyles, tokens } from "@fluentui/react-components";
import { reducedTransparencyMedia } from "@/theme/materials";
import { materialTokens } from "@/theme/theme";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { ULTRABLUR_FADE_MS, type UltraBlurLayer } from "@/ultrablur/useUltraBlurLayers";

const useStyles = makeStyles({
  base: {
    position: "fixed",
    inset: 0,
    zIndex: 0,
    pointerEvents: "none",
    backgroundColor: materialTokens.fillBase,
    overflow: "hidden",
  },
  layer: {
    position: "fixed",
    inset: 0,
    pointerEvents: "none",
    // Stretched, or a tall window would only show the middle: one flat colour.
    backgroundSize: "100% 100%",
    // Blur and the smoked dim are baked into the bitmap: no CSS filter here.
    transitionProperty: "opacity",
    transitionDuration: `${ULTRABLUR_FADE_MS}ms`,
    transitionTimingFunction: tokens.curveEasyEase,
    willChange: "opacity",
    "@media (prefers-reduced-motion: reduce)": {
      transitionDuration: "0ms",
      willChange: "auto",
    },
    [reducedTransparencyMedia]: {
      display: "none",
    },
  },
});

/**
 * A layer whose only paint is one image is composited as that image, and the
 * compositor scales the 480 × 270 bitmap to the viewport on every frame the
 * Acrylic header's backdrop is re-read (album p95 16.8 → 33.4 ms on one CPU,
 * software compositing). A second, empty background layer makes Chromium
 * raster the scaled bitmap into the layer's tiles once instead.
 */
const rasterOnce = "linear-gradient(transparent, transparent)";

/**
 * The base layer: UltraBlur over the solid base, which only shows where UltraBlur is off.
 * What covers the whole window, such as the full-screen player, brings its own layers.
 */
export function UltraBlurBackground({ layers: own }: { layers?: UltraBlurLayer[] }) {
  const { layers: ofPage } = useUltraBlurContext();
  const layers = own ?? ofPage;
  const styles = useStyles();
  return (
    <div className={styles.base} data-testid="app-base-layer" aria-hidden="true">
      {layers.map((layer) => (
        <div
          key={layer.id}
          data-ultrablur-layer=""
          className={styles.layer}
          style={{ backgroundImage: `url("${layer.url}"), ${rasterOnce}`, opacity: layer.visible ? 1 : 0 }}
        />
      ))}
    </div>
  );
}
