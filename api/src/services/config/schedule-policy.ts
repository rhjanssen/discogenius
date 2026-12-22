
export type MonitoringPassWorkflow = "full-cycle" | "curation-cycle" | "root-scan-cycle";

export function normalizeMonitoringPassWorkflow(workflow?: MonitoringPassWorkflow): MonitoringPassWorkflow | undefined {
    if (workflow === "full-cycle" || workflow === "curation-cycle" || workflow === "root-scan-cycle") {
        return workflow;
    }

    return undefined;
}

export function resolveMonitoringPassWorkflow(value: unknown): MonitoringPassWorkflow | null {
    if (value === "full-cycle" || value === "curation-cycle" || value === "root-scan-cycle") {
        return value;
    }

    return null;
}

export function normalizeArtistIds(artistIds?: string[]) {
    if (!Array.isArray(artistIds)) {
        return undefined;
    }

    const normalized = artistIds.map((value) => String(value).trim()).filter(Boolean);
    return normalized.length > 0 ? normalized : [];
}

export function parseScheduledTaskTime(raw?: string | null): number | null {
    if (!raw) {
        return null;
    }

    // SQLite CURRENT_TIMESTAMP is UTC but serializes as
    // `YYYY-MM-DD HH:MM:SS` without an explicit zone. Date.parse treats that
    // shape as local time, which makes a freshly queued task appear hours old
    // in non-UTC deployments and can immediately requeue short schedules.
    const sqliteUtcTimestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
    const normalized = sqliteUtcTimestamp.test(raw)
        ? `${raw.replace(" ", "T")}Z`
        : raw;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

export function isScheduledTaskDue(intervalMinutes: number, lastQueuedAt?: string | null): boolean {
    const lastQueuedTime = parseScheduledTaskTime(lastQueuedAt ?? null);
    if (lastQueuedTime === null) {
        return true;
    }

    const now = Date.now();
    // If the wall clock moved backwards (or a database was restored from a
    // machine with a future clock), do not suppress the task until that future
    // timestamp catches up. Treat it as due; a successful enqueue rewrites
    // last_queued_at with the current authoritative SQLite clock.
    if (lastQueuedTime > now) {
        return true;
    }

    return now - lastQueuedTime >= intervalMinutes * 60_000;
}
