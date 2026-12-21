import { Text, mergeClasses } from "@fluentui/react-components";
import { SemanticStatusIcon } from "@/components/ui/SemanticStatusIcon";
import { useActivityStyles } from "./activityStyles";

interface CachedRefreshNoticeProps {
    visible: boolean;
    cachedLabel: string;
    errorMessage?: string;
}

const CachedRefreshNotice = ({ visible, cachedLabel, errorMessage }: CachedRefreshNoticeProps) => {
    const styles = useActivityStyles();

    if (!visible) {
        return null;
    }

    return (
        <div className={mergeClasses(styles.syncNotice, styles.syncNoticeError)}>
            <SemanticStatusIcon status="error" size={24} />
            <Text size={200} className={styles.syncNoticeText}>
                {`Showing cached ${cachedLabel}${errorMessage ? ` (${errorMessage})` : ""}`}
            </Text>
        </div>
    );
};

export default CachedRefreshNotice;