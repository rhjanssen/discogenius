import { Card, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import type { ReactNode } from "react";
import { cardSurfaceStyles } from "@/theme/materials";

interface SettingsCardProps {
    children: ReactNode;
    className?: string;
}

const useStyles = makeStyles({
    card: {
        ...cardSurfaceStyles,
        // Rows bring their own padding and dividers.
        padding: tokens.spacingVerticalNone,
        gap: tokens.spacingVerticalNone,
        overflow: "hidden",
        width: "100%",
        boxSizing: "border-box",
    },
});

/**
 * Fluent Card shell for settings groups: a translucent WinUI card.
 */
export const SettingsCard = ({ children, className }: SettingsCardProps) => {
    const styles = useStyles();
    return (
        <Card appearance="filled-alternative" className={mergeClasses(styles.card, className)}>
            {children}
        </Card>
    );
};

export default SettingsCard;
