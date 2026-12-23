import { makeStyles, mergeClasses } from "@fluentui/react-components";
import { acrylicChromeAttribute, acrylicFillStyles, chromeBaseStyles, chromeBlurStyles } from "@/theme/materials";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";

const useStyles = makeStyles({
  part: { position: "absolute", inset: 0, zIndex: -1, pointerEvents: "none" },
  blur: chromeBlurStyles,
  // The base is fixed to the window, so it lines up with the one behind the page; the clip keeps it to the bar.
  base: { ...chromeBaseStyles, clipPath: "inset(0)" },
  fill: acrylicFillStyles,
});

/**
 * Acrylic for a bar that content scrolls beneath: the same base and fill as the
 * navigation pane, so together they are one surface, with the blurred content
 * faintly through it. The parent is its stacking context.
 */
export function ChromeBackdrop({ className }: { className?: string }) {
  const styles = useStyles();
  return (
    <>
      <div className={mergeClasses(styles.part, styles.blur)} aria-hidden="true" {...acrylicChromeAttribute} />
      <div className={mergeClasses(styles.part, styles.base)} aria-hidden="true"><UltraBlurBackground /></div>
      <div className={mergeClasses(styles.part, styles.fill, className)} aria-hidden="true" />
    </>
  );
}
