/**
 * Status badges following Fluent UI v9 design patterns
 * Centralized badge definitions to ensure consistency across the app
 */

import { Badge, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { CheckmarkCircle16Filled } from "@fluentui/react-icons";
import React from "react";

const useStyles = makeStyles({
    downloaded: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: tokens.colorPaletteGreenBackground3,
        color: tokens.colorNeutralForegroundStaticInverted,
        borderRadius: tokens.borderRadiusCircular,
        padding: tokens.spacingHorizontalXXS,
        boxShadow: tokens.shadow4,
    },
    icon: {
        width: "12px",
        height: "12px",
    },
});

/**
 * Downloaded badge - indicates media is available in library
 */
export const DownloadedBadge: React.FC<{ className?: string }> = ({ className }) => {
    const styles = useStyles();
    return (
        <div
            className={mergeClasses(styles.downloaded, className)}
            title="Downloaded"
            aria-label="Downloaded"
            role="img"
        >
            <CheckmarkCircle16Filled className={styles.icon} />
        </div>
    );
};

export const NotScannedBadge: React.FC<{ className?: string }> = ({ className }) => (
    <Badge appearance="tint" color="warning" size="small" className={className}>
        Not scanned
    </Badge>
);
