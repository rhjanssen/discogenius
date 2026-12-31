import {
  Button,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  useIsOverflowItemVisible,
  useOverflowMenu,
  useRestoreFocusTarget,
} from "@fluentui/react-components";
import {
  MoreHorizontal24Regular,
  MoreHorizontal24Filled,
  bundleIcon
} from "@fluentui/react-icons";

const MoreHorizontal24 = bundleIcon(MoreHorizontal24Filled, MoreHorizontal24Regular);

export interface OverflowAction {
  key: string;
  label: string;
  icon?: JSX.Element;
  disabled?: boolean;
  onClick: () => void;
  priority?: number;
}

const OverflowMenuItem = ({ action }: { action: OverflowAction }) => {
  const isVisible = useIsOverflowItemVisible(action.key);
  if (isVisible) return null;
  return (
    <MenuItem icon={action.icon} disabled={action.disabled} onClick={action.onClick}>
      {action.label}
    </MenuItem>
  );
};

export const ActionOverflowMenu = ({ actions, className, iconOnly = false, alwaysVisible = false, label = "More actions" }: {
  actions: OverflowAction[];
  className?: string;
  iconOnly?: boolean;
  /** Set when some of the actions exist only in this menu. */
  alwaysVisible?: boolean;
  label?: string;
}) => {
  const { ref, isOverflowing } = useOverflowMenu<HTMLButtonElement>();
  // Menu actions often open a dialog; closing it returns focus here.
  const restoreFocusTarget = useRestoreFocusTarget();
  if (!isOverflowing && !alwaysVisible) return null;
  return (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button
          ref={ref}
          appearance="subtle"
          icon={<MoreHorizontal24 />}
          aria-label={label}
          className={className}
          {...restoreFocusTarget}
        >
          {iconOnly ? undefined : "More"}
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {actions.map((action) => (
            <OverflowMenuItem key={action.key} action={action} />
          ))}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
};
