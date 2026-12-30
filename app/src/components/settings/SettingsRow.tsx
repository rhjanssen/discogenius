import type { ReactNode } from "react";
import { Checkbox, Label, Radio, RadioGroup, Subtitle2, Switch, Text, Toolbar, ToolbarRadioButton, ToolbarRadioGroup, makeStyles, tokens, useId, type ToggleButtonProps } from "@fluentui/react-components";
import { breakpointMedia } from "@/hooks/useBreakpoint";

const divider = `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`;

const useStyles = makeStyles({
    group: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalS, minWidth: 0 },
    groupTitle: { margin: 0 },
    row: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        columnGap: tokens.spacingHorizontalL,
        rowGap: tokens.spacingVerticalS,
        padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL}`,
        borderBottom: divider,
        ":last-child": { borderBottom: "none" },
    },
    toggleRow: { flexWrap: "nowrap" },
    icon: { display: "flex", flexShrink: 0 },
    text: { display: "flex", flexDirection: "column", gap: tokens.spacingVerticalXXS, flex: "1 1 240px", minWidth: 0 },
    label: { cursor: "pointer" },
    description: { color: tokens.colorNeutralForeground2, maxWidth: "72ch" },
    control: {
        display: "flex",
        alignItems: "center",
        flexShrink: 0,
        gap: tokens.spacingHorizontalS,
        [breakpointMedia.compactOnly]: { maxWidth: "100%" },
    },
    fields: {
        display: "flex",
        flexDirection: "column",
        gap: tokens.spacingVerticalM,
        padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL}`,
        borderBottom: divider,
        ":last-child": { borderBottom: "none" },
    },
    choices: {
        display: "flex",
        flexDirection: "column",
        padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`,
        borderBottom: divider,
        ":last-child": { borderBottom: "none" },
    },
    segments: { padding: tokens.spacingVerticalNone },
    choiceLabel: { display: "flex", alignItems: "center", gap: tokens.spacingHorizontalS },
    choiceText: { display: "flex", flexDirection: "column" },
    checks: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
        padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalS}`,
    },
});

/** A titled group of settings: the heading above, one card below. */
export function SettingsGroup({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
    const styles = useStyles();
    return (
        <div className={styles.group}>
            <div className={styles.choiceText}>
                <Subtitle2 as="h3" className={styles.groupTitle}>{title}</Subtitle2>
                {description ? <Text className={styles.description}>{description}</Text> : null}
            </div>
            {children}
        </div>
    );
}

function RowText({ title, description, htmlFor }: { title: string; description?: ReactNode; htmlFor?: string }) {
    const styles = useStyles();
    return (
        <div className={styles.text}>
            {htmlFor ? (
                <Label htmlFor={htmlFor} weight="semibold" className={styles.label}>{title}</Label>
            ) : (
                <Text weight="semibold">{title}</Text>
            )}
            {description ? <Text size={200} className={styles.description}>{description}</Text> : null}
        </div>
    );
}

/** One setting in a card: what it is on the left, its control on the right. */
export function SettingsRow({ title, description, htmlFor, children }: { title: string; description?: ReactNode; htmlFor?: string; children?: ReactNode }) {
    const styles = useStyles();
    return (
        <div className={styles.row}>
            <RowText title={title} description={description} htmlFor={htmlFor} />
            {children ? <div className={styles.control}>{children}</div> : null}
        </div>
    );
}

export function SettingsToggle({ icon, title, description, checked, onChange }: {
    icon?: ReactNode;
    title: string;
    description?: ReactNode;
    checked: boolean;
    onChange: (checked: boolean) => void;
}) {
    const styles = useStyles();
    const id = useId("settings-toggle-");
    return (
        <div className={`${styles.row} ${styles.toggleRow}`}>
            {icon ? <span className={styles.icon}>{icon}</span> : null}
            <RowText title={title} description={description} htmlFor={id} />
            <Switch id={id} checked={checked} onChange={(_, data) => onChange(data.checked)} />
        </div>
    );
}

/** A few short choices that need no explanation, side by side as buttons. */
export function SettingsSegments<T extends string>({ title, description, value, options, onChange }: {
    title: string;
    description?: ReactNode;
    value: T;
    options: ReadonlyArray<{ value: T; label: string; icon?: ToggleButtonProps["icon"] }>;
    onChange: (value: T) => void;
}) {
    const styles = useStyles();
    return (
        <SettingsRow title={title} description={description}>
            <Toolbar
                className={styles.segments}
                aria-label={title}
                checkedValues={{ [title]: [value] }}
                onCheckedValueChange={(_, data) => onChange(data.checkedItems[0] as T)}
            >
                <ToolbarRadioGroup>
                    {options.map((option) => (
                        <ToolbarRadioButton key={option.value} name={title} value={option.value} icon={option.icon}>{option.label}</ToolbarRadioButton>
                    ))}
                </ToolbarRadioGroup>
            </Toolbar>
        </SettingsRow>
    );
}

/** Fields that need the full width of the card. */
export function SettingsFields({ children }: { children: ReactNode }) {
    return <div className={useStyles().fields}>{children}</div>;
}

export function SettingsChoices<T extends string>({ label, value, options, onChange }: {
    label: string;
    value: T;
    options: ReadonlyArray<{ value: T; label: string; description?: string; icon?: ReactNode }>;
    onChange: (value: T) => void;
}) {
    const styles = useStyles();
    return (
        <RadioGroup className={styles.choices} aria-label={label} value={value} onChange={(_, data) => onChange(data.value as T)}>
            {options.map((option) => (
                <Radio
                    key={option.value}
                    value={option.value}
                    label={(
                        <span className={styles.choiceLabel}>
                            {option.icon}
                            <span className={styles.choiceText}>
                                <Text weight="semibold">{option.label}</Text>
                                {option.description ? <Text size={200} className={styles.description}>{option.description}</Text> : null}
                            </span>
                        </span>
                    )}
                />
            ))}
        </RadioGroup>
    );
}

export function SettingsChecks<K extends string>({ label, options, isChecked, onChange }: {
    label: string;
    options: ReadonlyArray<{ key: K; title: string }>;
    isChecked: (key: K) => boolean;
    onChange: (key: K, checked: boolean) => void;
}) {
    return (
        <div role="group" aria-label={label} className={useStyles().checks}>
            {options.map(({ key, title }) => (
                <Checkbox key={key} label={title} checked={isChecked(key)} onChange={(_, data) => onChange(key, data.checked === true)} />
            ))}
        </div>
    );
}
