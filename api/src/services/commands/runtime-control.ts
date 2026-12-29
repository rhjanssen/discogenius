import { db } from "../../database.js";

const BACKGROUND_WORK_PAUSED_KEY = "background_work_paused";

/** One durable control in `runtime_controls`: live state that must survive a restart. */
export function getRuntimeControl(key: string): { value: string; updated_at: string } | undefined {
    return db.prepare("SELECT value, updated_at FROM runtime_controls WHERE control_key = ?")
        .get(key) as { value: string; updated_at: string } | undefined;
}

export function setRuntimeControl(key: string, value: string): void {
    db.prepare(`
        INSERT INTO runtime_controls (control_key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(control_key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, value);
}

/** While true no queued command starts, except downloads and imports, which have their own pause. */
export function isBackgroundWorkPaused(): boolean {
    return getRuntimeControl(BACKGROUND_WORK_PAUSED_KEY)?.value === "true";
}

export function setBackgroundWorkPaused(isPaused: boolean): void {
    setRuntimeControl(BACKGROUND_WORK_PAUSED_KEY, String(isPaused));
}
