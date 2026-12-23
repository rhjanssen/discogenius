import type { ReactNode } from "react";
import { Button, Spinner } from "@fluentui/react-components";
import { EmptyState, ErrorState } from "@/components/ui/ContentState";

interface Loadable {
    data?: unknown;
    error: unknown;
    fetchStatus: string;
    refetch: () => unknown;
}

/** Shows settings once everything they edit has loaded, so no control ever shows a value the server did not send. */
export function SettingsLoaded({ queries, children }: { queries: Loadable[]; children: () => ReactNode }) {
    const missing = queries.filter((query) => query.data === undefined);
    if (missing.length === 0) return children();
    if (missing.some((query) => query.fetchStatus === "paused")) {
        return <EmptyState title="You're offline" description="Settings load when the connection returns." />;
    }
    const failed = missing.find((query) => query.error);
    if (!failed) return <Spinner label="Loading settings…" />;
    return (
        <ErrorState
            title="Settings unavailable"
            error={failed.error as Error}
            actions={<Button onClick={() => missing.forEach((query) => void query.refetch())}>Retry</Button>}
        />
    );
}
