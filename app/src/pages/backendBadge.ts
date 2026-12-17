import type { BackendCapabilitySnapshotContract } from "@contracts/system-status";

export function backendBadge(backend: BackendCapabilitySnapshotContract): {
    label: string;
    color: "informative" | "success" | "warning" | "danger";
} {
    if (!backend.required) return { label: "Not required", color: "informative" };
    if (!backend.available) return { label: "Unavailable", color: "danger" };
    if (!backend.ready) return { label: "Not ready", color: "warning" };
    return { label: "Available", color: "success" };
}
