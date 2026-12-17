import { makeStyles, tokens } from "@fluentui/react-components";
import { baseLayerColor, reducedTransparencyMedia } from "@/theme/materials";
import { ULTRABLUR_FADE_MS, type UltraBlurLayer } from "@/ultrablur/useUltraBlurLayers";

const useStyles = makeStyles({
  base: {
    position: "fixed",
    inset: 0,
    zIndex: 0,
    pointerEvents: "none",
    backgroundColor: baseLayerColor,
    overflow: "hidden",
  },
  layer: {
    position: "fixed",
    inset: 0,
    pointerEvents: "none",
    backgroundSize: "cover",
    backgroundPosition: "center",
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

export function UltraBlurLayers({ layers }: { layers: UltraBlurLayer[] }) {
  const styles = useStyles();
  return (
    <>
      {layers.map((layer) => (
        <div
          key={layer.id}
          data-ultrablur-layer=""
          className={styles.layer}
          style={{ backgroundImage: `url("${layer.url}")`, opacity: layer.visible ? 1 : 0 }}
        />
      ))}
    </>
  );
}

/** The base layer: the neutral Fluent canvas, with the artwork UltraBlur fading over it. */
export function UltraBlurBackground({ layers }: { layers: UltraBlurLayer[] }) {
  const styles = useStyles();
  return (
    <div className={styles.base} data-testid="app-base-layer" aria-hidden="true">
      <UltraBlurLayers layers={layers} />
    </div>
  );
}
