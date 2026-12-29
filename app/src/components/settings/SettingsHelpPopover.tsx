import type { ReactNode } from "react";
import {
  Button,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { Info16Regular } from "@fluentui/react-icons";

const useStyles = makeStyles({
  labelRow: {
    display: "inline-flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalXXS,
  },
  helpButton: {
    minWidth: "auto",
    height: "20px",
    padding: 0,
    color: tokens.colorNeutralForeground3,
  },
  popover: {
    maxWidth: "320px",
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
  },
});

export function SettingsLabelWithHelp({
  label,
  helpLabel,
  children,
}: {
  label: string;
  helpLabel: string;
  children: ReactNode;
}) {
  const styles = useStyles();
  return (
    <span className={styles.labelRow}>
      {label}
      <Popover withArrow>
        <PopoverTrigger disableButtonEnhancement>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className={styles.helpButton}
            icon={<Info16Regular />}
            aria-label={helpLabel}
          />
        </PopoverTrigger>
        <PopoverSurface className={styles.popover}>{children}</PopoverSurface>
      </Popover>
    </span>
  );
}
