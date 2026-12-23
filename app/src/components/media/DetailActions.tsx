import type { ReactElement } from "react";
import { Button, makeStyles, mergeClasses, Overflow, OverflowItem, tokens, useRestoreFocusTarget } from "@fluentui/react-components";
import { ActionOverflowMenu, type OverflowAction } from "@/components/overflow/ActionOverflowMenu";
import { AppTooltip } from "@/components/ui/AppTooltip";

export interface DetailAction extends OverflowAction {
  tooltip?: string;
  primary?: boolean;
  /** Replaces the button, for an action that opens its own menu. */
  control?: ReactElement;
}

const MORE_WIDTH = "72px";
const MOBILE_SLOT_WIDTH = `calc((100% - 3 * ${tokens.spacingHorizontalXS} - ${MORE_WIDTH}) / 3)`;

const useStyles = makeStyles({
  // On a phone: three equal slots and More, each an icon over its label.
  row: {
    display: "flex",
    flexWrap: "nowrap",
    alignItems: "stretch",
    justifyContent: "center",
    width: "100%",
    minWidth: 0,
    gap: tokens.spacingHorizontalXS,
    // Overflow measures against a clipped row; the padding keeps focus rings whole.
    overflow: "hidden",
    padding: tokens.spacingVerticalXXS,
    margin: `calc(-1 * ${tokens.spacingVerticalXXS})`,
    boxSizing: "content-box",
    "& > *": {
      flex: "1 0 auto",
      minWidth: MOBILE_SLOT_WIDTH,
      maxWidth: MOBILE_SLOT_WIDTH,
      boxSizing: "border-box",
    },
    "& > [aria-label='More actions']": {
      flex: "0 0 auto",
      minWidth: MORE_WIDTH,
      maxWidth: MORE_WIDTH,
    },
    "@media (min-width: 768px)": {
      alignItems: "center",
      justifyContent: "flex-start",
      gap: tokens.spacingHorizontalXXS,
      "& > *": { flex: "0 0 auto", minWidth: "auto", maxWidth: "none" },
      "& > [aria-label='More actions']": { minWidth: "auto", maxWidth: "none" },
    },
  },
  // A subtle button has no edge of its own: its icon lines up with the title.
  flush: {
    "@media (min-width: 768px)": { marginLeft: `calc(-1 * ${tokens.spacingHorizontalM})` },
  },
  control: { display: "flex", "& > *": { flex: 1 } },
  button: {
    borderRadius: tokens.borderRadiusXLarge,
    flexDirection: "column",
    justifyContent: "flex-start",
    gap: tokens.spacingVerticalXXS,
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalXS}`,
    fontSize: tokens.fontSizeBase100,
    lineHeight: tokens.lineHeightBase100,
    whiteSpace: "normal",
    overflowWrap: "anywhere",
    "& .fui-Button__icon": { marginRight: 0 },
    "@media (min-width: 768px)": {
      flexDirection: "row",
      justifyContent: "center",
      gap: tokens.spacingHorizontalSNudge,
      padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
      fontSize: tokens.fontSizeBase300,
      lineHeight: tokens.lineHeightBase300,
      whiteSpace: "nowrap",
      overflowWrap: "normal",
    },
  },
});

/** The look of a button in this row, for an action with its own `control`. */
export const useDetailActionButtonClass = () => useStyles().button;

/**
 * The action row of a detail page. `actions` move into More from the end when
 * the row is too narrow; `menuActions` are always in More.
 */
export function DetailActions({ actions, menuActions = [] }: { actions: DetailAction[]; menuActions?: OverflowAction[] }) {
  const styles = useStyles();
  // An action may open a dialog; closing it returns focus here.
  const restoreFocusTarget = useRestoreFocusTarget();
  return (
    <Overflow minimumVisible={3} hasHiddenItems={menuActions.length > 0}>
      <div className={mergeClasses(styles.row, !actions[0]?.primary && styles.flush)}>
        {actions.map((action, index) => (
          <OverflowItem key={action.key} id={action.key} priority={actions.length - index}>
            {action.control ? <div className={styles.control}>{action.control}</div> : (
              <AppTooltip content={action.tooltip ?? action.label} relationship="description">
                <Button
                  appearance={action.primary ? "primary" : "subtle"}
                  icon={action.icon}
                  disabledFocusable={action.disabled}
                  onClick={action.onClick}
                  className={styles.button}
                  {...restoreFocusTarget}
                >
                  {action.label}
                </Button>
              </AppTooltip>
            )}
          </OverflowItem>
        ))}
        <ActionOverflowMenu actions={[...actions, ...menuActions]} className={styles.button} alwaysVisible={menuActions.length > 0} />
      </div>
    </Overflow>
  );
}
