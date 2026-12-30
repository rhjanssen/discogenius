import { Skeleton, SkeletonItem, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useCardStyles, useGridStyles } from "@/components/cards/cardStyles";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";

const useStyles = makeStyles({
  hidden: { visibility: "hidden" },
  // More cards than any window shows, so that no row ends halfway.
  screenful: { maxHeight: "100vh", overflowY: "clip" },
  square: { aspectRatio: "1 / 1", height: "auto", borderRadius: tokens.borderRadiusNone },
  wide: { aspectRatio: "16 / 9", height: "auto", borderRadius: tokens.borderRadiusNone },
  title: { height: tokens.lineHeightBase300, width: "78%" },
  subtitle: { height: tokens.lineHeightBase200, width: "60%" },
});

interface CardGridSkeletonProps {
  isWide?: boolean;
  layout?: "grid" | "carousel";
}

/** Empty cards in the size of the real ones. They hold their place, and show only when loading takes a moment. */
export function CardGridSkeleton({ isWide = false, layout = "grid" }: CardGridSkeletonProps) {
  const styles = useStyles();
  const cardStyles = useCardStyles();
  const gridStyles = useGridStyles();
  const isVisible = useDelayedVisible(true);

  return (
    <Skeleton
      appearance="translucent"
      className={mergeClasses(gridStyles[layout], layout === "grid" && styles.screenful, !isVisible && styles.hidden)}
      aria-busy="true"
      aria-label="Loading"
    >
      {Array.from({ length: layout === "grid" ? 40 : 12 }, (_, card) => (
        <div key={card} className={cardStyles.card}>
          <SkeletonItem className={isWide ? styles.wide : styles.square} />
          <div className={cardStyles.cardContent}>
            <SkeletonItem className={styles.title} />
            <SkeletonItem className={styles.subtitle} />
          </div>
        </div>
      ))}
    </Skeleton>
  );
}
