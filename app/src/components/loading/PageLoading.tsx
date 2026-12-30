import { Spinner, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useDelayedVisible } from "@/hooks/useDelayedVisible";

const useStyles = makeStyles({
  root: {
    minHeight: "240px",
    width: "100%",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: tokens.spacingHorizontalL,
    boxSizing: "border-box",
  },
});

/** The loading state of a page, list or table. It holds its place, and shows only when loading takes a moment. */
export function PageLoading({ label = "Loading…", className }: { label?: string; className?: string }) {
  const styles = useStyles();
  const isVisible = useDelayedVisible(true);

  return (
    <div className={mergeClasses(styles.root, className)} aria-busy="true">
      {isVisible ? <Spinner size="medium" labelPosition="below" label={label} /> : null}
    </div>
  );
}
