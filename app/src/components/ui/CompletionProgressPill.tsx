import { ProgressBar, Text, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";

const useStyles = makeStyles({
  root: {
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    gap: tokens.spacingVerticalXXS,
    width: "100%",
    minWidth: "56px",
    maxWidth: "120px",
  },
  label: {
    fontVariantNumeric: "tabular-nums",
    color: tokens.colorNeutralForeground2,
    whiteSpace: "nowrap",
    textAlign: "center",
    lineHeight: tokens.lineHeightBase100,
  },
});

export function CompletionProgressPill({
  value,
  total,
  title,
  color,
  className,
}: {
  value: number;
  total: number;
  title?: string;
  /** Default: green when complete, the accent colour until then. */
  color?: string;
  className?: string;
}) {
  const styles = useStyles();
  const normalizedValue = Number.isFinite(value) ? Math.max(0, value) : 0;
  const normalizedTotal = Number.isFinite(total) ? Math.max(0, total) : 0;
  const fraction = normalizedTotal > 0
    ? Math.min(1, normalizedValue / normalizedTotal)
    : 0;
  const complete = normalizedTotal > 0 && normalizedValue >= normalizedTotal;
  const accessibleTitle = title || `${normalizedValue} of ${normalizedTotal}`;

  return (
    <div className={mergeClasses(styles.root, className)} title={accessibleTitle}>
      <Text size={100} className={styles.label}>
        {normalizedValue} / {normalizedTotal}
      </Text>
      <ProgressBar
        shape="rounded"
        thickness="medium"
        color={complete ? "success" : "brand"}
        bar={color ? { style: { backgroundColor: color } } : undefined}
        value={fraction}
        aria-valuenow={normalizedValue}
        aria-valuemin={0}
        aria-valuemax={normalizedTotal}
        aria-label={accessibleTitle}
      />
    </div>
  );
}
