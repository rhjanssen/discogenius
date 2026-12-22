import type { BackendCapabilitySnapshotContract, SystemStatusContract } from "@contracts/system-status";

interface StatusBadge {
    label: string;
    color: "informative" | "success" | "warning" | "danger";
}

export function backendBadge(backend: BackendCapabilitySnapshotContract): StatusBadge {
    if (!backend.required) return { label: "Not required", color: "informative" };
    if (!backend.available) return { label: "Unavailable", color: "danger" };
    if (!backend.ready) return { label: "Not ready", color: "warning" };
    return { label: "Available", color: "success" };
}

export function downloadsBadge(queue: SystemStatusContract["controls"]["downloadQueue"]): StatusBadge {
    if (queue.disabled) return { label: "Downloads disabled", color: "informative" };
    if (queue.isPaused) return { label: "Downloads paused (saved)", color: "warning" };
    return { label: "Downloads running", color: "success" };
}
