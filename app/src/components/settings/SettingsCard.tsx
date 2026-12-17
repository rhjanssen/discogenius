import { Card, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import type { ReactNode } from "react";
import { layerSurfaceStyles } from "@/theme/materials";

interface SettingsCardProps {
    children: ReactNode;
    className?: string;
}

const useStyles = makeStyles({
    card: {
        ...layerSurfaceStyles,
        // Row dividers live inside; zero padding so Settings rows edge-align.
        padding: tokens.spacingVerticalNone,
        overflow: "hidden",
        width: "100%",
        boxSizing: "border-box",
    },
});

/**
 * Fluent Card shell for settings groups, on the shared solid content layer.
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
