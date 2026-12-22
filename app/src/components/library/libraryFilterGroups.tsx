import {
    ArrowDownload24Regular,
    CloudArrowDown24Regular,
    Eye24Regular,
    EyeOff24Regular,
    LockClosed24Regular,
    LockOpen24Regular,
} from "@fluentui/react-icons";
import type { FilterGroup } from "@/components/FilterMenu";
import type { StatusFilters } from "@/utils/statusFilters";

export type LibraryTypeFilter = "all" | "stereo" | "spatial" | "video";

const ANY = "all";

export function libraryTypeFilterGroup(value: LibraryTypeFilter, onChange: (value: LibraryTypeFilter) => void): FilterGroup {
    return {
        name: "library",
        label: "Library type",
        single: true,
        options: [
            { value: ANY, label: "All types" },
            { value: "stereo", label: "Stereo only" },
            { value: "spatial", label: "Spatial only" },
            { value: "video", label: "Videos only" },
        ],
        checked: [value],
        onChange: ([next]) => onChange(next as LibraryTypeFilter),
    };
}

/** A choice of one value, or `undefined` for all of them. */
export function optionalFilterGroup(
    group: Pick<FilterGroup, "name" | "label" | "options"> & { allLabel: string },
    value: string | undefined,
    onChange: (value: string | undefined) => void,
): FilterGroup {
    return {
        name: group.name,
        label: group.label,
        single: true,
        options: [{ value: ANY, label: group.allLabel }, ...group.options],
        checked: [value ?? ANY],
        onChange: ([next]) => onChange(next === ANY ? undefined : next),
    };
}

const STATUS_GROUPS = [
    {
        name: "monitoring",
        label: "Monitoring",
        options: [
            { value: "onlyMonitored", label: "Monitored", icon: <Eye24Regular /> },
            { value: "onlyUnmonitored", label: "Unmonitored", icon: <EyeOff24Regular /> },
        ],
    },
    {
        name: "lock",
        label: "Lock",
        options: [
            { value: "onlyLocked", label: "Locked", icon: <LockClosed24Regular /> },
            { value: "onlyUnlocked", label: "Unlocked", icon: <LockOpen24Regular /> },
        ],
    },
    {
        name: "download",
        label: "Download",
        options: [
            { value: "onlyDownloaded", label: "Downloaded", icon: <ArrowDownload24Regular /> },
            { value: "onlyNotDownloaded", label: "Not downloaded", icon: <CloudArrowDown24Regular /> },
        ],
    },
] as const;

export function statusFilterGroups(
    filters: StatusFilters,
    onChange: (filters: StatusFilters) => void,
    hidden: { lock?: boolean; download?: boolean } = {},
): FilterGroup[] {
    return STATUS_GROUPS
        .filter(({ name }) => name === "monitoring" || !hidden[name])
        .map((group) => ({
            ...group,
            checked: group.options.map(({ value }) => value).filter((key) => filters[key]),
            onChange: (checked) => onChange({
                ...filters,
                ...Object.fromEntries(group.options.map(({ value }) => [value, checked.includes(value)])),
            }),
        }));
}
