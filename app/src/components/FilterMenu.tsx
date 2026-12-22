import { Fragment, type ReactElement } from "react";
import {
    Button,
    Menu,
    MenuDivider,
    MenuGroup,
    MenuGroupHeader,
    MenuItemCheckbox,
    MenuItemRadio,
    MenuList,
    MenuPopover,
    MenuTrigger,
    makeStyles,
    mergeClasses,
    tokens,
} from "@fluentui/react-components";
import { Filter24Filled, Filter24Regular, bundleIcon } from "@fluentui/react-icons";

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

const FilterMenu = ({ groups, className, hideLabelOnMobile = false, trigger }: FilterMenuProps) => {
    const styles = useStyles();
    const activeCount = groups.reduce((count, { single, checked, options }) => (
        count + (single ? Number(checked[0] !== options[0].value) : checked.length)
    ), 0);
    const label = activeCount > 0 ? `Filters (${activeCount})` : "Filters";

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
                </MenuList>
            </MenuPopover>
        </Menu>
    );
};

export default FilterMenu;
