import { Fragment, useRef, type ReactElement } from "react";
import { flushSync } from "react-dom";
import {
    Button,
    Menu,
    MenuDivider,
    MenuGroup,
    MenuGroupHeader,
    MenuItem,
    MenuItemCheckbox,
    MenuItemRadio,
    MenuList,
    MenuPopover,
    MenuTrigger,
    makeStyles,
    mergeClasses,
    tokens,
} from "@fluentui/react-components";
import { Dismiss16Regular, Filter24Filled, Filter24Regular, bundleIcon } from "@fluentui/react-icons";

const Filter24 = bundleIcon(Filter24Filled, Filter24Regular);

export interface FilterGroup {
    name: string;
    label: string;
    options: ReadonlyArray<{ value: string; label: string; icon?: ReactElement }>;
    checked: readonly string[];
    /** One choice at a time. The first option then means "no filter". */
    single?: boolean;
    onChange: (checked: string[]) => void;
}

interface FilterMenuProps {
    groups: readonly FilterGroup[];
    className?: string;
    hideLabelOnMobile?: boolean;
    /** Replaces the button, such as a MenuItem in an overflow menu. */
    trigger?: ReactElement;
}

const useStyles = makeStyles({
    triggerButton: {
        flex: "0 0 auto",
        minWidth: "max-content",
        whiteSpace: "nowrap",
    },
    activeTriggerButton: {
        color: tokens.colorBrandForeground1,
    },
    mobileHiddenLabel: {
        "@media (max-width: 639px)": {
            display: "none",
        },
    },
});

function isGroupActive({ single, checked, options }: FilterGroup): boolean {
    return single ? (options.length > 0 && checked[0] !== options[0].value) : checked.length > 0;
}

const FilterMenu = ({ groups, className, hideLabelOnMobile = false, trigger }: FilterMenuProps) => {
    const styles = useStyles();
    const groupsRef = useRef(groups);
    groupsRef.current = groups;
    const activeCount = groups.reduce((count, group) => (
        count + (group.single ? Number(isGroupActive(group)) : group.checked.length)
    ), 0);
    const label = activeCount > 0 ? `Filters (${activeCount})` : "Filters";

    const handleClear = () => {
        const activeNames = groupsRef.current.filter(isGroupActive).map((group) => group.name);
        // Flush each reset so callers sharing one state object across multiple groups
        // re-render fresh closures before the next group's onChange runs.
        for (const name of activeNames) {
            const current = groupsRef.current.find((group) => group.name === name);
            if (!current || !isGroupActive(current)) continue;
            const next = current.single ? [current.options[0].value] : [];
            flushSync(() => {
                current.onChange(next);
            });
        }
    };

    return (
        <Menu
            checkedValues={Object.fromEntries(groups.map(({ name, checked }) => [name, [...checked]]))}
            onCheckedValueChange={(_event, { name, checkedItems }) => (
                groups.find((group) => group.name === name)?.onChange(checkedItems)
            )}
        >
            <MenuTrigger disableButtonEnhancement>
                {trigger ?? (
                    <Button
                        icon={<Filter24 />}
                        appearance="subtle"
                        className={mergeClasses(className, styles.triggerButton, activeCount > 0 && styles.activeTriggerButton)}
                        aria-label={label}
                    >
                        <span className={hideLabelOnMobile ? styles.mobileHiddenLabel : undefined}>{label}</span>
                    </Button>
                )}
            </MenuTrigger>
            <MenuPopover>
                <MenuList>
                    {groups.map((group, index) => {
                        const Item = group.single ? MenuItemRadio : MenuItemCheckbox;
                        return (
                            <Fragment key={group.name}>
                                {index > 0 ? <MenuDivider /> : null}
                                <MenuGroup>
                                    <MenuGroupHeader>{group.label}</MenuGroupHeader>
                                    {group.options.map((option) => (
                                        <Item key={option.value} name={group.name} value={option.value} icon={option.icon}>
                                            {option.label}
                                        </Item>
                                    ))}
                                </MenuGroup>
                            </Fragment>
                        );
                    })}
                    {activeCount > 0 ? (
                        <>
                            <MenuDivider />
                            <MenuItem icon={<Dismiss16Regular />} onClick={handleClear}>
                                Clear filters
                            </MenuItem>
                        </>
                    ) : null}
                </MenuList>
            </MenuPopover>
        </Menu>
    );
};

export default FilterMenu;
